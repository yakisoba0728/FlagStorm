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
  scoringEvents,
  submissions,
  teams,
  type EventRow,
} from '../db/schema.js';
import type { Db } from '../db/client.js';
import { assertEventWriter, badRequest, findEventBySlug } from './helpers.js';
import { requireRole } from './auth.js';

/**
 * import JSON의 문제 항목 스키마 (부분 필드 허용 — 누락은 기본값 보충).
 * 공유 계약 CreateChallengeRequest(shared)의 부분집합 + sortOrder 확장:
 * 이벤트 JSON import와 대량 문제 import 엔드포인트가 함께 사용한다.
 */
const importChallengeSchema = z.object({
  // 슬러그 규칙은 API 생성 경로(challenges.ts CHALLENGE_SLUG_RE)와 동일 —
  // import로 생성된 문제도 API CONTRACT와 동일한 슬러그를 갖는다.
  slug: z
    .string()
    .regex(/^[a-z0-9-]{1,60}$/, 'slug must match ^[a-z0-9-]{1,60}$'),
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
  // 팀 슬러그는 kebab-case (teams.ts kebabCase 생성 규칙과 동일 문자 클래스)
  slug: z
    .string()
    .regex(/^[a-z0-9-]{1,60}$/, 'slug must be lowercase alphanumeric with dashes')
    .optional(),
  name: z.string().min(1).max(100),
  joinCode: z.string().min(1).max(32).optional(),
});

/** import JSON 최상위 스키마 — event/challenges/teams 부분 필드 허용 */
export const importJsonSchema = z.object({
  schemaVersion: z.number().int().positive().optional(),
  event: z
    .object({
      // 슬러그/모드 열거형은 API 생성 경로(events.ts)와 동일 계약 —
      // 임의 문자열 modes가 이벤트에 영속되는 것을 차단한다.
      slug: z
        .string()
        .regex(/^[a-z0-9-]{3,40}$/, 'slug must match ^[a-z0-9-]{3,40}$')
        .optional(),
      name: z.string().min(1).max(200).optional(),
      description: z.string().max(20000).nullable().optional(),
      modes: z
        .array(
          z.enum([
            'jeopardy',
            'attack_defense',
            'koth',
            'hybrid',
            'cyber_range',
            'training',
          ]),
        )
        .min(1)
        .optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      scoringRules: z.array(z.record(z.string(), z.unknown())).optional(),
      defaultLocale: z.enum(['ko', 'en']).optional(),
      eventDomain: z.string().max(200).nullable().optional(),
      startsAt: z.string().datetime().nullable().optional(),
      endsAt: z.string().datetime().nullable().optional(),
    })
    .optional(),
  // 항목 단위 검증은 upsertChallengeItem의 safeParse가 수행한다 — 스키마
  // 실패 항목은 전체 import를 깨지 않고 skipped로 집계된다 (문서화된 계약:
  // "스키마 검증 실패 항목만 skipped로 집계 — 재수입으로 수렴"). 대량 문제
  // import 라우트(/challenges/import)와 동일한 관대함.
  challenges: z.array(z.unknown()).max(500).optional(),
  teams: z.array(z.unknown()).max(500).optional(),
  // H2 (백업 v2) — 채점 원장 + 제출 행. 모두 optional: v1 페이로드(구조만)
  // 는 그대로 Import되고, v2는 채점 데이터까지 복원한다 (추가 필드 — 마이그레이션 분기 불요).
  scoringEvents: z
    .array(
      z.object({
        idempotencyKey: z.string().min(1).max(200),
        teamId: z.string().uuid().nullable().optional(),
        type: z.string().min(1).max(50),
        source: z.enum(['native', 'rule', 'manual', 'system']).optional(),
        pointsDelta: z.number().int(),
        subject: z.record(z.string(), z.unknown()).optional(),
        createdAt: z.string().datetime().nullable().optional(),
      }),
    )
    .max(50000)
    .optional(),
  submissions: z
    .array(
      z.object({
        teamId: z.string().uuid(),
        challengeId: z.string().uuid(),
        kind: z
          .enum(['flag', 'attack', 'defense', 'hint_purchase', 'service_action'])
          .optional(),
        payload: z.string().min(1).max(5000),
        idempotencyKey: z.string().min(1).max(200),
        result: z.enum(['pending', 'correct', 'incorrect', 'error']).optional(),
        pointsAwarded: z.number().int().optional(),
        meta: z.record(z.string(), z.unknown()).optional(),
        createdAt: z.string().datetime().nullable().optional(),
      }),
    )
    .max(50000)
    .optional(),
});

/**
 * H3 — 지원 payload schemaVersion 레지스트리. v1=구조만(event/challenges/
 * teams), v2=구조+채점 데이터(scoringEvents/submissions, 추가 필드).
 * 알 수 없는 버전은 400 (fail-closed). 포맷이 v3+로 진화하면 여기에 버전을
 * 등재하고 마이그레이션 단계(migrateVNext)를 추가한다.
 */
export const SUPPORTED_BACKUP_SCHEMA_VERSIONS = new Set([1, 2]);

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
  /**
   * H2 (백업 v2) — 채점 원장/제출 upsert 집계.
   * imported=신규, existing=멱등 충돌(이미 존재 — 수렴), skipped=FK 참조
   * 불가(팀/문제 없음) 또는 스키마 실패.
   */
  scoringEvents: { imported: number; existing: number; skipped: number };
  submissions: { imported: number; existing: number; skipped: number };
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
async function uniqueJoinCode(db: ImportDb): Promise<string> {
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
 * import 헬퍼가 소비하는 최소 DB 인터페이스 — Db(프로덕션 인스턴스)와
 * db.transaction()의 트랜잭션 객체 모두를 만족시킨다 (보안 라운드3 픽스:
 * importEventJson을 트랜잭션으로 래핑해도 헬퍼들이 그대로 동작).
 */
export type ImportDb = Pick<Db, 'select' | 'insert' | 'update'>;

/**
 * 문제 upsert 코어 — (eventId, slug) 자연 키 멱등. 검증 실패 항목은 null
 * (스킵)을 반환한다. 이벤트 JSON import(importEventJson)와 대량 문제 import
 * 라우트가 공유한다.
 */
export async function upsertChallengeItem(
  db: ImportDb,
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
 * 원자성 (보안 라운드3 픽스 #2b): 모든 쓰기는 단일 db.transaction이다 —
 * 부분 실패 시 전체 롤백된다. 스키마 검증 실패 항목만 skipped로 집계한다
 * (데이터 손실이 아닌 스킵 — 재수입으로 수렴). 제공된 joinCode는 유니크
 * 인덱스와 대조하며 충돌 시 400 (픽스 #2a).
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

  // H3 — schemaVersion 레지스트리 검사: 알 수 없는 버전은 400 (fail-closed).
  // v1/v2는 추가 필드 관계로 마이그레이션 분기 없이 공통 경로로 Import된다.
  if (
    data.schemaVersion !== undefined &&
    !SUPPORTED_BACKUP_SCHEMA_VERSIONS.has(data.schemaVersion)
  ) {
    const supported = [...SUPPORTED_BACKUP_SCHEMA_VERSIONS]
      .sort((a, b) => a - b)
      .join(', ');
    const err = new Error(
      `Unsupported schemaVersion: ${data.schemaVersion} (supported: ${supported})`,
    ) as Error & { statusCode: number };
    err.statusCode = 400;
    throw err;
  }

  // 쓰기 단계는 단일 트랜잭션 (보안 라운드3 픽스 #2b) — 부분 실패 시 전체
  // 롤백되어 "멱등 수렴" 주장이 성립한다 (중간 상태 남음 없음). 검증
  // (스키마 파싱/슬러그 일치)은 트랜잭션 밖에서 먼저 수행한다.
  return db.transaction(async (tx) => {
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
        await tx.update(events).set(patch).where(eq(events.id, event.id));
      }
    }

    const upserted: ImportResult['upserted'] = [];
    let imported = 0;
    let updated = 0;
    let skipped = 0;

    // 2. 문제 upsert — (eventId, slug) 자연 키 (재수렴 멱등, 코어 공유)
    for (const item of data.challenges ?? []) {
      const result = await upsertChallengeItem(tx, event, item, actorUserId);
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
      const [existing] = await tx
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.eventId, event.id), eq(teams.slug, slug)));
      if (existing) {
        await tx
          .update(teams)
          .set({ name: t.name })
          .where(eq(teams.id, existing.id));
        teamUpdated++;
      } else {
        // 제공된 joinCode는 유니크 인덱스(teams_join_code_uid, 전역)와
        // 대조한다 (보안 라운드3 픽스 #2a) — 충돌 시 400 거부. 같은 페이로드
        // 내 중복도 선행 INSERT가 같은 트랜잭션에서 보여 잡힌다.
        if (t.joinCode) {
          const [taken] = await tx
            .select({ id: teams.id })
            .from(teams)
            .where(eq(teams.joinCode, t.joinCode))
            .limit(1);
          if (taken) {
            const err = new Error(
              `joinCode already in use: ${t.joinCode}`,
            ) as Error & { statusCode: number };
            err.statusCode = 400;
            throw err;
          }
        }
        await tx.insert(teams).values({
          eventId: event.id,
          slug,
          name: t.name,
          joinCode: t.joinCode ?? (await uniqueJoinCode(tx)),
          createdBy: actorUserId,
        });
        teamCreated++;
      }
    }

    // ── H2 (백업 v2): 채점 데이터 upsert — 원장(진실 원천, ADR-004) + 제출 행 ──
    // FK 검증 집합: 2/3단계에서 upsert된 타깃 이벤트의 팀/문제 id.
    const [eventTeamRows, eventChallengeRows] = await Promise.all([
      tx.select({ id: teams.id }).from(teams).where(eq(teams.eventId, event.id)),
      tx.select({ id: challenges.id }).from(challenges).where(eq(challenges.eventId, event.id)),
    ]);
    const teamIdSet = new Set(eventTeamRows.map((t) => t.id));
    const challengeIdSet = new Set(eventChallengeRows.map((c) => c.id));

    // 4. 채점 원장 upsert — idempotencyKey 자연 키, onConflictDoNothing으로
    //    기존 행 보존 (append-only 불변식, ADR-004 — UPDATE 없음).
    //    teamId가 타깃 이벤트에 없는 행은 skip (FK 안전).
    const scoringStats = { imported: 0, existing: 0, skipped: 0 };
    for (const se of data.scoringEvents ?? []) {
      if (
        se.teamId !== null &&
        se.teamId !== undefined &&
        !teamIdSet.has(se.teamId)
      ) {
        scoringStats.skipped++;
        continue;
      }
      const insertedSe = await tx
        .insert(scoringEvents)
        .values({
          eventId: event.id,
          teamId: se.teamId ?? null,
          type: se.type,
          source: se.source ?? 'native',
          pointsDelta: se.pointsDelta,
          idempotencyKey: se.idempotencyKey,
          subject: se.subject ?? {},
          ...(se.createdAt ? { createdAt: new Date(se.createdAt) } : {}),
        })
        .onConflictDoNothing()
        .returning();
      if (insertedSe.length > 0) scoringStats.imported++;
      else scoringStats.existing++;
    }

    // 5. 제출 행 upsert — (teamId, challengeId, idempotencyKey) 자연 키.
    //    부분 유니크 정답 인덱스 충돌도 onConflictDoNothing이 흡수한다.
    //    팀/문제 참조가 없는 행은 skip (FK 안전).
    const submissionStats = { imported: 0, existing: 0, skipped: 0 };
    for (const s of data.submissions ?? []) {
      if (!teamIdSet.has(s.teamId) || !challengeIdSet.has(s.challengeId)) {
        submissionStats.skipped++;
        continue;
      }
      const insertedSub = await tx
        .insert(submissions)
        .values({
          eventId: event.id,
          teamId: s.teamId,
          challengeId: s.challengeId,
          kind: s.kind ?? 'flag',
          payload: s.payload,
          idempotencyKey: s.idempotencyKey,
          result: s.result ?? 'pending',
          pointsAwarded: s.pointsAwarded ?? 0,
          meta: s.meta ?? {},
          ...(s.createdAt ? { createdAt: new Date(s.createdAt) } : {}),
        })
        .onConflictDoNothing()
        .returning();
      if (insertedSub.length > 0) submissionStats.imported++;
      else submissionStats.existing++;
    }

    return {
      imported,
      updated,
      skipped,
      upserted,
      event: { slug: event.slug, updated: Boolean(data.event) },
      teamUpserts: { created: teamCreated, updated: teamUpdated },
      scoringEvents: scoringStats,
      submissions: submissionStats,
    };
  });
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
        // M3/M-6(보안) — 역할 게이트 외에 이벤트 스코프 쓰기 권한 검사
        assertEventWriter(app, user, event);
        const body = z
          .object({
            // 항목 단위 검증은 upsertChallengeItem이 수행한다 (실패 항목은
            // skipped로 집계 — 부분 import 허용, 재호출로 수렴)
            challenges: z.array(z.unknown()).max(500),
          })
          .safeParse(req.body);
        if (!body.success) throw badRequest(app, body.error);

        // 쓰기 단계는 단일 트랜잭션 (이벤트 import와 동일 원자성 정책 —
        // 부분 실패 시 전체 롤백)
        const { imported, skipped, upserted } = await db.transaction(
          async (tx) => {
            const upserted: Array<{
              slug: string;
              action: 'created' | 'updated';
            }> = [];
            let imported = 0;
            let skipped = 0;
            for (const item of body.data.challenges) {
              const result = await upsertChallengeItem(tx, event, item, user.id);
              if (!result) {
                skipped++;
                continue;
              }
              if (result.action === 'created') imported++;
              upserted.push(result);
            }
            return { imported, skipped, upserted };
          },
        );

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
        // M3/M-6(보안) — 역할 게이트 외에 이벤트 스코프 쓰기 권한 검사
        assertEventWriter(app, user, event);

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

