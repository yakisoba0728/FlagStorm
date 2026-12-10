/**
 * 문제(Challenge) API — 이벤트 스코프 CRUD (FR-J1~J6).
 * 목록은 solveCount(서브쿼리)와 내 상태(myStatus)를 포함한다.
 * DELETE는 하드 삭제가 아니라 status='archived' 소프트 삭제 (데이터 모델 §3.4).
 */
import { and, asc, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type {
  Challenge,
  ChallengeConfig,
  DeepPartial,
  ServiceBundle,
  User,
} from '@flagstorm/shared';
import { deepMergeConfig } from '@flagstorm/shared';
import {
  auditLog,
  challenges,
  submissions,
  type ChallengeRow,
  type EventRow,
} from '../db/schema.js';
import { withChallengeConfigDefaults } from '../app.js';
import type { AppDeps, AppOptions } from '../app.js';
import { mapChallengeForPlayer } from './mappers.js';
import {
  assertEventWriter,
  badRequest,
  findEventBySlug,
  findUserTeamsInEvent,
} from './helpers.js';
import { requireAuth } from './auth.js';
import { decaySchema } from './events.js';

const CHALLENGE_SLUG_RE = /^[a-z0-9-]{1,60}$/;

const flagConfigSchema = z
  .object({
    type: z.enum(['static', 'regex', 'dynamic_hmac']),
    value: z.string().max(500).optional(),
    /** 정규식 플래그 — ReDoS 가드: 최대 길이 200 (FR-J2) */
    pattern: z.string().max(200).optional(),
    dynamicSecretRef: z.string().max(100).optional(),
  })
  .superRefine((flag, ctx) => {
    // 약한 기본값 방지: 타입별 필수 필드를 강제한다
    if (
      flag.type === 'static' &&
      (!flag.value || flag.value.trim().length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['value'],
        message: 'static flag requires a non-empty value',
      });
    }
    if (
      flag.type === 'regex' &&
      (!flag.pattern || flag.pattern.trim().length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pattern'],
        message: 'regex flag requires a non-empty pattern',
      });
    }
    // dynamic_hmac: value/pattern 불필요 — HMAC을 이벤트 시크릿과
    // teamSlug:challengeSlug에서 계산한다 (FR-J2)
  });

const hintSchema = z.object({
  id: z.string().min(1).max(50),
  text: z.string().min(1).max(2000),
  cost: z.number().int().min(0),
  revealAt: z
    .union([
      z.object({ type: z.literal('time'), at: z.string().datetime() }),
      z.object({ type: z.literal('manual') }),
    ])
    .optional(),
});

const challengeConfigSchema = z.object({
  flag: flagConfigSchema.optional(),
  hints: z.array(hintSchema).max(20).optional(),
  firstBloodBonus: z.number().int().optional(),
  decay: decaySchema.optional(),
  unlock: z
    .object({
      type: z.enum(['immediate', 'time', 'category', 'sequential']),
      params: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

const bundleSchema = z.object({
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(500),
        content: z.string().optional(),
        contentRef: z.string().optional(),
        sizeBytes: z.number().int().nonnegative().optional(),
      }),
    )
    .optional(),
  service: z
    .object({
      image: z.string().max(300).optional(),
      command: z.string().max(2000).optional(),
      ports: z
        .array(
          z.object({
            internal: z.number().int().min(1).max(65535),
            protocol: z.enum(['http', 'tcp', 'udp']),
          }),
        )
        .optional(),
      healthcheck: z
        .object({
          type: z.enum(['http', 'tcp']),
          path: z.string().max(500).optional(),
          expectStatus: z.number().int().optional(),
          expectBody: z.string().max(500).optional(),
          port: z.number().int().min(1).max(65535).optional(),
        })
        .optional(),
      resources: z
        .object({
          cpu: z.string().max(20).optional(),
          memoryMb: z.number().int().positive().optional(),
          diskMb: z.number().int().positive().optional(),
        })
        .optional(),
    })
    .optional(),
});

const createChallengeSchema = z.object({
  slug: z.string().regex(CHALLENGE_SLUG_RE, 'slug must match ^[a-z0-9-]{1,60}$'),
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(50000),
  category: z.string().min(1).max(50),
  points: z.number().int().positive('points must be > 0'),
  config: challengeConfigSchema.optional(),
  bundle: bundleSchema.optional(),
  status: z.enum(['draft', 'published', 'hidden', 'archived']).optional(),
});

const patchChallengeSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().min(1).max(50000).optional(),
  category: z.string().min(1).max(50).optional(),
  points: z.number().int().positive('points must be > 0').optional(),
  status: z.enum(['draft', 'published', 'hidden', 'archived']).optional(),
  sortOrder: z.number().int().optional(),
  config: challengeConfigSchema.optional(),
  bundle: bundleSchema.optional(),
});

/** 문제 CRUD + 목록 파생 필드(solveCount/myStatus) */
export function challengeRoutes(deps: AppDeps, _options: AppOptions): FastifyPluginAsync {
  const { db } = deps;

  /** 사용자 팀의 문제별 내 상태 맵. 이벤트에 팀이 없으면 null (myStatus 생략). */
  async function myStatusMap(
    userId: string,
    eventId: string,
  ): Promise<Map<string, NonNullable<Challenge['myStatus']>> | null> {
    const userTeams = await findUserTeamsInEvent(db, userId, eventId);
    if (userTeams.length === 0) return null;
    const teamId = userTeams[0].team.id;
    const subs = await db
      .select({
        challengeId: submissions.challengeId,
        kind: submissions.kind,
        result: submissions.result,
      })
      .from(submissions)
      .where(eq(submissions.teamId, teamId));
    const map = new Map<string, NonNullable<Challenge['myStatus']>>();
    for (const s of subs) {
      const cur = map.get(s.challengeId) ?? 'unsolved';
      if (s.kind === 'flag' && s.result === 'correct') {
        map.set(s.challengeId, 'solved');
      } else if (cur === 'unsolved') {
        map.set(s.challengeId, 'submitted');
      }
    }
    return map;
  }

  /**
   * 문제 해석 — 슬러그 또는 uuid 모두 허용 (Stream D 경로 계약).
   * uuid 비교는 id를 text로 캐스팅해 비-uuid 파라미터의 22P02를 피한다.
   */
  async function findChallengeBySlugOrId(
    eventId: string,
    param: string,
  ): Promise<ChallengeRow | null> {
    const row = await db.query.challenges.findFirst({
      where: and(
        eq(challenges.eventId, eventId),
        or(
          eq(challenges.slug, param),
          sql`${challenges.id}::text = ${param}`,
        ),
      ),
    });
    return row ?? null;
  }

  /** 이벤트 쓰기 권한 사용자 여부 (비인증 = false → 참가자 뷰) */
  function isWriterFor(user: User | null, event: EventRow): boolean {
    if (!user) return false;
    return (
      user.role === 'organizer' ||
      user.role === 'admin' ||
      event.createdBy === user.id
    );
  }

  return async function challengePlugin(app: FastifyInstance) {
    // POST /api/events/:slug/challenges
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/challenges',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const parsed = createChallengeSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;
        const config = withChallengeConfigDefaults(
          body.config as Partial<ChallengeConfig> | undefined,
        );
        const [row] = await db
          .insert(challenges)
          .values({
            eventId: event.id,
            slug: body.slug,
            title: body.title,
            description: body.description,
            category: body.category,
            points: body.points,
            status: body.status ?? 'draft',
            config,
            bundle: (body.bundle as ServiceBundle | undefined) ?? null,
            createdBy: user.id,
          })
          .returning();
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'challenge.created',
          after: { challengeId: row.id, slug: row.slug, points: row.points },
        });
        return reply.code(201).send(mapChallengeForPlayer(row, true));
      },
    );

    // GET /api/events/:slug/challenges — 공개 읽기 (관전 모드)
    // 작성자(organizer/admin/이벤트 생성자)는 전체 상태, 참가자에게는 published만.
    // solveCount(서브쿼리) + 팀 멤버에게만 myStatus.
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/challenges',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        const isWriter = isWriterFor(user, event);
        const rows = await db
          .select({
            challenge: challenges,
            solveCount: sql<number>`(SELECT COUNT(*)::int FROM submissions s WHERE s.challenge_id = ${challenges.id} AND s.kind = 'flag' AND s.result = 'correct')`,
          })
          .from(challenges)
          .where(
            isWriter
              ? eq(challenges.eventId, event.id)
              : and(
                  eq(challenges.eventId, event.id),
                  eq(challenges.status, 'published'),
                ),
          )
          .orderBy(asc(challenges.sortOrder), asc(challenges.createdAt));
        const statusMap = user ? await myStatusMap(user.id, event.id) : null;
        return {
          challenges: rows.map((r) => {
            const base = mapChallengeForPlayer(r.challenge, isWriter);
            return {
              ...base,
              solveCount: r.solveCount,
              ...(statusMap
                ? { myStatus: statusMap.get(base.id) ?? ('unsolved' as const) }
                : {}),
            };
          }),
        };
      },
    );

    // GET /api/events/:slug/challenges/:challengeSlug — 공개 읽기 (관전 모드)
    // 비-작성자에게는 published 문제만 노출 (draft/hidden/archived는 404)
    app.get<{ Params: { slug: string; challengeSlug: string } }>(
      '/events/:slug/challenges/:challengeSlug',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        const isWriter = isWriterFor(user, event);
        const row = await findChallengeBySlugOrId(
          event.id,
          req.params.challengeSlug,
        );
        if (!row || (!isWriter && row.status !== 'published')) {
          throw app.httpErrors.notFound(
            `Challenge not found: ${req.params.challengeSlug}`,
          );
        }
        const [withCount] = await db
          .select({
            challenge: challenges,
            solveCount: sql<number>`(SELECT COUNT(*)::int FROM submissions s WHERE s.challenge_id = ${challenges.id} AND s.kind = 'flag' AND s.result = 'correct')`,
          })
          .from(challenges)
          .where(eq(challenges.id, row.id));
        const statusMap = user ? await myStatusMap(user.id, event.id) : null;
        const base = mapChallengeForPlayer(withCount.challenge, isWriter);
        return {
          ...base,
          solveCount: withCount.solveCount,
          ...(statusMap
            ? { myStatus: statusMap.get(base.id) ?? ('unsolved' as const) }
            : {}),
        };
      },
    );

    // PATCH /api/events/:slug/challenges/:challengeSlug
    app.patch<{ Params: { slug: string; challengeSlug: string } }>(
      '/events/:slug/challenges/:challengeSlug',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const row = await findChallengeBySlugOrId(
          event.id,
          req.params.challengeSlug,
        );
        if (!row) {
          throw app.httpErrors.notFound(
            `Challenge not found: ${req.params.challengeSlug}`,
          );
        }
        const parsed = patchChallengeSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;
        const updates: Partial<typeof challenges.$inferInsert> = {
          updatedAt: new Date(),
        };
        if (body.title !== undefined) updates.title = body.title;
        if (body.description !== undefined) updates.description = body.description;
        if (body.category !== undefined) updates.category = body.category;
        if (body.points !== undefined) updates.points = body.points;
        if (body.status !== undefined) updates.status = body.status;
        if (body.sortOrder !== undefined) updates.sortOrder = body.sortOrder;
        // 중첩 부분 패치 — 기존 config에 deep-merge 후 기본값 채움
        if (body.config !== undefined) {
          updates.config = withChallengeConfigDefaults(
            deepMergeConfig(
              row.config as ChallengeConfig,
              body.config as DeepPartial<ChallengeConfig>,
            ) as Partial<ChallengeConfig>,
          );
        }
        if (body.bundle !== undefined) updates.bundle = body.bundle as ServiceBundle;
        const [updated] = await db
          .update(challenges)
          .set(updates)
          .where(eq(challenges.id, row.id))
          .returning();
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'challenge.updated',
          before: { challengeId: row.id, slug: row.slug },
          after: { challengeId: updated.id, slug: updated.slug, points: updated.points },
        });
        return mapChallengeForPlayer(updated, true);
      },
    );

    // DELETE /api/events/:slug/challenges/:challengeSlug — 소프트 삭제(archived)
    app.delete<{ Params: { slug: string; challengeSlug: string } }>(
      '/events/:slug/challenges/:challengeSlug',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const row = await findChallengeBySlugOrId(
          event.id,
          req.params.challengeSlug,
        );
        if (!row) {
          throw app.httpErrors.notFound(
            `Challenge not found: ${req.params.challengeSlug}`,
          );
        }
        await db
          .update(challenges)
          .set({ status: 'archived', updatedAt: new Date() })
          .where(eq(challenges.id, row.id));
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'challenge.archived',
          before: { challengeId: row.id, status: row.status },
          after: { challengeId: row.id, status: 'archived' },
        });
        return reply.code(204).send();
      },
    );
  };
}