/**
 * 이벤트 JSON import API (SHOULD #8 / FR-P3 완료) — 멱등 upsert.
 *
 * 계약: POST /api/events/:slug/import body {json} — json은 객체 또는
 * JSON 문자열(파싱 실패 시 400). 자연 키 upsert (M5 plan §3.3.2):
 * - event: :slug 타깃 이벤트의 필드 갱신 (payload에 존재하는 필드만)
 * - challenges: (eventId, slug) 기준 update-or-insert (멱등 — 재수입 수렴)
 * - teams: (eventId, slug) 기준 update-or-insert (slug 없으면 name에서 생성)
 *
 * 부분 실패 시에도 재호출이 같은 결과로 수렴한다 (멱등 upsert이 안전망 —
 * 명시적 트랜잭션 대신 문서화된 결정).
 *
 * importEventJson 코어는 backup restore가 재사용한다 (백업 payload = 이 형식).
 */
import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { ChallengeConfig } from '@flagstorm/shared';
import type { AppDeps } from '../app.js';
import {
  auditLog,
  challenges,
  events,
  teams,
  type EventRow,
} from '../db/schema.js';
import type { Db } from '../db/client.js';
import { badRequest, findEventBySlug } from './helpers.js';
import { requireRole } from './auth.js';

/**
 * import JSON의 문제 항목 스키마 (부분 필드 허용 — 누락은 기본값 보충).
 * 공유 계약 CreateChallengeRequest(shared)의 부분집합 + sortOrder 확장:
 * 이벤트 JSON import와 대량 문제 import 엔드포인트가 함께 사용한다.
 */
const importChallengeSchema = z.object({
  slug: z.string().min(1).max(100),
  title: z.string().min(1).max(200),
  description: z.string().max(20000).optional(),
  category: z.string().min(1).max(100).optional(),
  points: z.number().int().min(0).max(100000).optional(),
  sortOrder: z.number().int().min(0).max(10000).optional(),
  status: z.enum(['draft', 'published', 'hidden', 'archived']).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  bundle: z.record(z.string(), z.unknown()).nullable().optional(),
});

/** import JSON의 팀 항목 스키마 */
const importTeamSchema = z.object({
  slug: z.string().min(1).max(60).optional(),
  name: z.string().min(1).max(100),
  joinCode: z.string().min(1).max(32).optional(),
});

/** import JSON 최상위 스키마 — event/challenges/teams 부분 필드 허용 */
export const importJsonSchema = z.object({
  schemaVersion: z.number().int().positive().optional(),
  event: z
    .object({
      slug: z.string().min(1).max(40).optional(),
      name: z.string().min(1).max(200).optional(),
      description: z.string().max(20000).nullable().optional(),
      modes: z.array(z.string().min(1).max(40)).min(1).optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      scoringRules: z.array(z.record(z.string(), z.unknown())).optional(),
      defaultLocale: z.enum(['ko', 'en']).optional(),
      eventDomain: z.string().max(200).nullable().optional(),
      startsAt: z.string().datetime().nullable().optional(),
      endsAt: z.string().datetime().nullable().optional(),
    })
    .optional(),
  challenges: z.array(importChallengeSchema).max(500).optional(),
  teams: z.array(importTeamSchema).max(500).optional(),
});

export type ImportJson = z.output<typeof importJsonSchema>;

/** import 결과 계약 ({imported, skipped, upserted} + 부가 집계) */
export interface ImportResult {
  /** 새로 생성된 문제 수 */
  imported: number;
  /** 갱신된 문제 수 */
  updated: number;
  /** 검증 실패로 건너뛴 항목 수 */
  skipped: number;
  /** 문제별 upsert 결과 (계약 필드) */
  upserted: Array<{ slug: string; action: 'created' | 'updated' }>;
  /** 타깃 이벤트 갱신 여부 */
  event: { slug: string; updated: boolean };
  /** 팀 upsert 집계 */
  teamUpserts: { created: number; updated: number };
}

/**
 * ChallengeConfig 기본값 채움 — app.ts의 withChallengeConfigDefaults와 동일
 * 규칙을 인라인한다 (모듈 그래프 순환 회피 — 앱 팩토리를 값으로 import하지
 * 않는다). 기본 플래그는 비어있지 않은 static 값 (생성 시 검증과 동일 규칙).
 */
function withDefaults(partial?: Record<string, unknown>): Record<string, unknown> {
  const c = (partial ?? {}) as Partial<ChallengeConfig>;
  return {
    flag: c.flag ?? { type: 'static', value: 'FLAGSTORM{changeme}' },
    hints: c.hints ?? [],
    unlock: c.unlock ?? { type: 'immediate' },
    ...(c.firstBloodBonus !== undefined
      ? { firstBloodBonus: c.firstBloodBonus }
      : {}),
    ...(c.decay !== undefined ? { decay: c.decay } : {}),
  };
}

/** 이름에서 슬러그 생성 (kebab-case, 공백 → 하이픈) */
function slugifyName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || `team-${randomBytes(3).toString('hex')}`
  );
}

/** 중복 회피 join code 생성 (재시도 상한 — 충돌 확률 무시 가능) */
async function uniqueJoinCode(db: Db): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomBytes(4).toString('hex').toUpperCase();
    const [existing] = await db
      .select({ id: teams.id })
      .from(teams)
      .where(eq(teams.joinCode, code))
      .limit(1);
    if (!existing) return code;
  }
  throw new Error('could not generate unique join code');
}

/**
 * 문제 upsert 코어 — (eventId, slug) 자연 키 멱등. 검증 실패 항목은 null
 * (스킵)을 반환한다. 이벤트 JSON import(importEventJson)와 대량 문제 import
 * 라우트가 공유한다.
 */
export async function upsertChallengeItem(
  db: Db,
  event: EventRow,
  item: unknown,
  actorUserId: string,
): Promise<{ slug: string; action: 'created' | 'updated' } | null> {
  const check = importChallengeSchema.safeParse(item);
  if (!check.success) return null;
  const c = check.data;
  const [existing] = await db
    .select({ id: challenges.id })
    .from(challenges)
    .where(and(eq(challenges.eventId, event.id), eq(challenges.slug, c.slug)));
  const config = withDefaults(c.config);
  if (existing) {
    await db
      .update(challenges)
      .set({
        title: c.title,
        description: c.description ?? '',
        category: c.category ?? 'general',
        points: c.points ?? 100,
        sortOrder: c.sortOrder ?? 0,
        ...(c.status !== undefined ? { status: c.status } : {}),
        ...(c.bundle !== undefined ? { bundle: c.bundle } : {}),
        config,
        updatedAt: new Date(),
      })
      .where(eq(challenges.id, existing.id));
    return { slug: c.slug, action: 'updated' };
  }
  await db.insert(challenges).values({
    eventId: event.id,
    slug: c.slug,
    title: c.title,
    description: c.description ?? '',
    category: c.category ?? 'general',
    points: c.points ?? 100,
    sortOrder: c.sortOrder ?? 0,
    status: c.status ?? 'draft',
    config,
    bundle: c.bundle ?? null,
    createdBy: actorUserId,
  });
  return { slug: c.slug, action: 'created' };
}

/**
 * 이벤트 JSON 멱등 import 코어 — event/challenges/teams를 자연 키로 upsert한다.
 * 호출자는 감사 기록을 책임진다 (import: 'event.imported', restore:
 * 'backup.restored' — 액션 명명이 다르다).
 *
 * 검증 실패 항목은 throw하지 않고 skipped로 집계한다 (부분 import 허용 —
 * 재수입으로 수렴).
 */
export async function importEventJson(
  db: Db,
  event: EventRow,
  json: unknown,
  actorUserId: string,
): Promise<ImportResult> {
  const parsed = importJsonSchema.safeParse(json);
  if (!parsed.success) {
    const err = new Error(
      parsed.error.issues
        .map((i) => `${i.path.join('.') || '(json)'}: ${i.message}`)
        .join('; '),
    ) as Error & { statusCode: number };
    err.statusCode = 400;
    throw err;
  }
  const data = parsed.data;

  // event.slug 일치 검사 — 타깃 이벤트(:slug)와 다르면 거부 (모호한 import 방지)
  if (data.event?.slug && data.event.slug !== event.slug) {
    const err = new Error(
      `Event slug mismatch: target '${event.slug}' vs payload '${data.event.slug}'`,
    ) as Error & { statusCode: number };
    err.statusCode = 400;
    throw err;
  }

  // 1. 이벤트 필드 갱신 — payload에 존재하는 필드만 (부분 갱신, 멱등)
  if (data.event) {
    const e = data.event;
    const patch: Partial<EventRow> = {};
    if (e.name !== undefined) patch.name = e.name;
    if (e.description !== undefined) patch.description = e.description;
    if (e.modes !== undefined) patch.modes = e.modes;
    if (e.config !== undefined) patch.config = e.config;
    if (e.scoringRules !== undefined) patch.scoringRules = e.scoringRules;
    if (e.defaultLocale !== undefined) patch.defaultLocale = e.defaultLocale;
    if (e.eventDomain !== undefined) patch.eventDomain = e.eventDomain;
    if (e.startsAt !== undefined)
      patch.startsAt = e.startsAt ? new Date(e.startsAt) : null;
    if (e.endsAt !== undefined)
      patch.endsAt = e.endsAt ? new Date(e.endsAt) : null;
    if (Object.keys(patch).length > 0) {
      await db.update(events).set(patch).where(eq(events.id, event.id));
    }
  }

  const upserted: ImportResult['upserted'] = [];
  let imported = 0;
  let updated = 0;
  let skipped = 0;

  // 2. 문제 upsert — (eventId, slug) 자연 키 (재수렴 멱등, 코어 공유)
  for (const item of data.challenges ?? []) {
    const result = await upsertChallengeItem(db, event, item, actorUserId);
    if (!result) {
      skipped++;
      continue;
    }
    if (result.action === 'created') imported++;
    else updated++;
    upserted.push(result);
  }

  // 3. 팀 upsert — (eventId, slug) 자연 키. slug 없으면 name에서 생성,
  // joinCode 없으면 생성 (중복 회피). 멤버십은 복구하지 않는다 (백업
  // 범위 결정 — 팀 정체성만 이식; 문서화된 결정).
  let teamCreated = 0;
  let teamUpdated = 0;
  for (const item of data.teams ?? []) {
    const check = importTeamSchema.safeParse(item);
    if (!check.success) {
      skipped++;
      continue;
    }
    const t = check.data;
    const slug = t.slug ?? slugifyName(t.name);
    const [existing] = await db
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.eventId, event.id), eq(teams.slug, slug)));
    if (existing) {
      await db
        .update(teams)
        .set({ name: t.name })
        .where(eq(teams.id, existing.id));
      teamUpdated++;
    } else {
      await db.insert(teams).values({
        eventId: event.id,
        slug,
        name: t.name,
        joinCode: t.joinCode ?? (await uniqueJoinCode(db)),
        createdBy: actorUserId,
      });
      teamCreated++;
    }
  }

  return {
    imported,
    updated,
    skipped,
    upserted,
    event: { slug: event.slug, updated: Boolean(data.event) },
    teamUpserts: { created: teamCreated, updated: teamUpdated },
  };
}

/**
 * 이벤트 JSON import 라우트:
 * - POST /api/events/:slug/import — 이벤트 전체 JSON 멱등 import
 *   (FR-P3 completion), 감사 기록 'event.imported'
 * - POST /api/events/:slug/challenges/import — 문제 대량 import
 *   (slug 기준 멱등 upsert, admin-ui BulkChallengeImport가 의존),
 *   감사 기록 'challenges.imported'
 *
 * 둘 다 writer(author/organizer/admin) 권한. 응답의 upserted는
 * {slug, action: 'created'|'updated'}[] — 프론트(adminClient)가 카운트로
 * 정규화해 사용한다.
 */
export function importRoutes(deps: AppDeps): FastifyPluginAsync {
  const { db } = deps;

  return async function importPlugin(app: FastifyInstance) {
    // POST /api/events/:slug/challenges/import — 문제 대량 가져오기
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/challenges/import',
      { preHandler: requireRole(app, ['author', 'organizer', 'admin']) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const body = z
          .object({
            // 항목 단위 검증은 upsertChallengeItem이 수행한다 (실패 항목은
            // skipped로 집계 — 부분 import 허용, 재호출로 수렴)
            challenges: z.array(z.unknown()).max(500),
          })
          .safeParse(req.body);
        if (!body.success) throw badRequest(app, body.error);

        const upserted: Array<{ slug: string; action: 'created' | 'updated' }> = [];
        let imported = 0;
        let skipped = 0;
        for (const item of body.data.challenges) {
          const result = await upsertChallengeItem(db, event, item, user.id);
          if (!result) {
            skipped++;
            continue;
          }
          if (result.action === 'created') imported++;
          upserted.push(result);
        }

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'challenges.imported',
          after: {
            slug: event.slug,
            imported,
            skipped,
            total: upserted.length,
          },
        });

        return { imported, skipped, upserted };
      },
    );

    app.post<{ Params: { slug: string } }>(
      '/events/:slug/import',
      { preHandler: requireRole(app, ['author', 'organizer', 'admin']) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();

        const body = z
          .object({
            json: z.union([
              z.record(z.string(), z.unknown()),
              z.string().min(1).max(2_000_000),
            ]),
          })
          .safeParse(req.body);
        if (!body.success) throw badRequest(app, body.error);

        let json: unknown = body.data.json;
        if (typeof json === 'string') {
          try {
            json = JSON.parse(json);
          } catch {
            throw app.httpErrors.badRequest('json: invalid JSON string');
          }
        }

        try {
          const result = await importEventJson(db, event, json, user.id);
          await db.insert(auditLog).values({
            eventId: event.id,
            actor: { type: 'user', id: user.id, name: user.displayName },
            action: 'event.imported',
            after: {
              slug: event.slug,
              imported: result.imported,
              updated: result.updated,
              skipped: result.skipped,
            },
          });
          return result;
        } catch (err) {
          if ((err as { statusCode?: number }).statusCode === 400) {
            throw app.httpErrors.badRequest((err as Error).message);
          }
          throw err;
        }
      },
    );
  };
}

