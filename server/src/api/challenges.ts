/**
 * 문제(Challenge) API — 이벤트 스코프 CRUD (FR-J1~J6).
 * 목록은 solveCount(서브쿼리)와 내 상태(myStatus)를 포함한다.
 * DELETE는 하드 삭제가 아니라 status='archived' 소프트 삭제 (데이터 모델 §3.4).
 */
import { and, asc, desc, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type {
  Challenge,
  ChallengeConfig,
  DeepPartial,
  ServiceBundle,
  UnlockConfig,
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
import type { Db } from '../db/client.js';
import { withChallengeConfigDefaults } from '../app.js';
import type { AppDeps, AppOptions } from '../app.js';
import { mapChallengeForPlayer } from './mappers.js';
import {
  assertEventReadable,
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
    // 설정 시점 정규식 검증 (events.ts attackEvidenceRegex refine과 동일
    // 패턴 — M-2 fail-closed): 잘못된 패턴은 400으로 거부되어 유효하지
    // 않은 정규식이 문제 설정에 영속되지 않는다.
    if (
      flag.type === 'regex' &&
      flag.pattern &&
      flag.pattern.trim().length > 0
    ) {
      try {
        new RegExp(flag.pattern);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pattern'],
          message: 'regex flag pattern must be a valid regular expression',
        });
      }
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
  // FR-J6: 생성 시 sortOrder 지정 가능 (순차 게이트/목록 순서 — 패치 스키마와 동일)
  sortOrder: z.number().int().optional(),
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

// ─────────────────────────────────────────────
// FR-J6 공개 게이트 판정 (challenge-creator-guide §5 목표 동작)
// ─────────────────────────────────────────────

/** 게이트 판정에 필요한 뷰어(팀) 상태 */
export interface UnlockGateContext {
  now: Date;
  /** 팀이 푼 문제 id 집합 (비로그인/무팀이면 빈 집합) */
  solvedChallengeIds: ReadonlySet<string>;
  /** 카테고리별 푼 문제 수 (category 게이트용) */
  solvedCountByCategory: ReadonlyMap<string, number>;
  /** 순서상 앞선 문제의 id (sequential 게이트용; 첫 문제면 null) */
  previousChallengeId: string | null;
}

/**
 * FR-J6 공개 게이트 판정 — 문제의 config.unlock 타입별 가시성을 판정한다.
 * - immediate: 즉시 전체 공개 (기본)
 * - time: params.at(ISO) 시각까지 비공개
 * - category: params.categoryId의 문제를 params.requiresSolved개 풀면 공개
 * - sequential: 순서상 앞선 문제가 풀리면 공개
 *
 * 잘못된 params는 immediate로 fail-open — 설정 오류가 전체 콘텐츠를
 * 숨기지 않게 한다 (문서화된 결정). 엔진 측 평가 헬퍼가 없어(api측 평가 —
 * review-infra 라우팅) 순수 함수로 export한다: 라우트(목록/상세/제출)가
 * 공유하고 단위 테스트 가능.
 */
export function isChallengeUnlocked(
  unlock: UnlockConfig | undefined,
  ctx: UnlockGateContext,
): boolean {
  switch (unlock?.type) {
    case 'time': {
      const at = (unlock.params as { at?: unknown } | undefined)?.at;
      if (typeof at !== 'string') return true;
      const revealAt = new Date(at);
      return Number.isNaN(revealAt.getTime()) ? true : ctx.now >= revealAt;
    }
    case 'category': {
      const p = unlock.params as
        | { categoryId?: unknown; requiresSolved?: unknown }
        | undefined;
      if (typeof p?.categoryId !== 'string') return true;
      const required =
        typeof p.requiresSolved === 'number' && p.requiresSolved > 0
          ? p.requiresSolved
          : 1;
      return (ctx.solvedCountByCategory.get(p.categoryId) ?? 0) >= required;
    }
    case 'sequential':
      // 첫 문제(선행 없음)는 즉시 공개; 아니면 선행 문제 풀이 시 공개
      return (
        ctx.previousChallengeId === null ||
        ctx.solvedChallengeIds.has(ctx.previousChallengeId)
      );
    case 'immediate':
    default:
      return true;
  }
}

/**
 * FR-J6 — 팀의 풀이 통계 ( 푼 문제 집합 + 카테고리별 풀이 수).
 * 게이트 판정 입력. kind='flag'의 정답 채점 기준 — 부분 유니크 인덱스
 * (team, challenge당 정답 1회)가 있어 정답 제출 수 = 푼 문제 수.
 */
export async function teamSolveStats(
  db: Db,
  teamId: string | undefined,
): Promise<{
  solvedIds: Set<string>;
  countByCategory: Map<string, number>;
}> {
  const solvedIds = new Set<string>();
  const countByCategory = new Map<string, number>();
  if (!teamId) return { solvedIds, countByCategory };
  const rows = await db
    .select({
      challengeId: submissions.challengeId,
      category: challenges.category,
    })
    .from(submissions)
    .innerJoin(challenges, eq(submissions.challengeId, challenges.id))
    .where(
      and(
        eq(submissions.teamId, teamId),
        eq(submissions.result, 'correct'),
        eq(submissions.kind, 'flag'),
      ),
    );
  for (const r of rows) {
    solvedIds.add(r.challengeId);
    countByCategory.set(r.category, (countByCategory.get(r.category) ?? 0) + 1);
  }
  return { solvedIds, countByCategory };
}

/**
 * FR-J6 — sequential 게이트용: 주어진 문제의 바로 앞 published 문제 id.
 * 목록 라우트와 동일한 순서 ((sortOrder ASC, createdAt ASC)의 역순 최대)로
 * 판정한다 — sortOrder 동률이어도 createdAt로 선행 문제를 결정적으로 찾는다.
 * 선행 published 문제가 없으면 null (첫 문제 — 즉시 공개).
 */
export async function findPreviousPublishedChallenge(
  db: Db,
  eventId: string,
  challenge: { sortOrder: number; createdAt: Date },
): Promise<string | null> {
  const [prev] = await db
    .select({ id: challenges.id })
    .from(challenges)
    .where(
      and(
        eq(challenges.eventId, eventId),
        eq(challenges.status, 'published'),
        sql`(
          ${challenges.sortOrder} < ${challenge.sortOrder}
          OR (
            ${challenges.sortOrder} = ${challenge.sortOrder}
            AND ${challenges.createdAt} < ${challenge.createdAt}
          )
        )`,
      ),
    )
    .orderBy(desc(challenges.sortOrder), desc(challenges.createdAt))
    .limit(1);
  return prev?.id ?? null;
}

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
        let row: ChallengeRow;
        try {
          [row] = await db
            .insert(challenges)
            .values({
              eventId: event.id,
              slug: body.slug,
              title: body.title,
              description: body.description,
              category: body.category,
              points: body.points,
              status: body.status ?? 'draft',
              sortOrder: body.sortOrder ?? 0,
              config,
              bundle: (body.bundle as ServiceBundle | undefined) ?? null,
              createdBy: user.id,
            })
            .returning();
        } catch (err) {
          // challenges_event_slug_uid (eventId, slug) 충돌 — 409 매핑
          // (events.ts/services.ts/hills.ts와 동일한 충돌 처리 패턴)
          if ((err as { code?: string }).code === '23505') {
            throw app.httpErrors.conflict(
              `Challenge slug already exists in this event: ${body.slug}`,
            );
          }
          throw err;
        }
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
        // M4 — draft 이벤트는 비라이터에게 404 (서브리지소트 공개 읽기 게이트)
        assertEventReadable(app, req.user, event);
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
        // FR-J6 — 공개 게이트: 비라이터에게 해제된 문제만 노출한다
        // (라이터는 전체 — 편집 관점). 판정 의미는 isChallengeUnlocked
        // (challenge-creator-guide §5). 비로그인/무팀이면 빈 풀이 집합으로
        // 평가된다 (time 게이트는 시간 기반, 그 외 게이트는 미해제 경향).
        let visibleRows = rows;
        if (!isWriter) {
          const userTeamId = user
            ? (await findUserTeamsInEvent(db, user.id, event.id))[0]?.team.id
            : undefined;
          const { solvedIds, countByCategory } = await teamSolveStats(
            db,
            userTeamId,
          );
          const now = new Date();
          visibleRows = rows.filter((r, i) =>
            isChallengeUnlocked(
              (r.challenge.config as ChallengeConfig).unlock,
              {
                now,
                solvedChallengeIds: solvedIds,
                solvedCountByCategory: countByCategory,
                // sequential 선행 문제 = 정렬 목록에서 직전 문제
                previousChallengeId:
                  i > 0 ? rows[i - 1]!.challenge.id : null,
              },
            ),
          );
        }
        return {
          challenges: visibleRows.map((r) => {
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
        // M4 — draft 이벤트는 비라이터에게 404
        assertEventReadable(app, req.user, event);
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
        // FR-J6 — 비라이터는 게이트 미통과 시 404 (목록 라우트와 일관:
        // 게이트 미해제 문제는 존재 자체를 숨긴다)
        if (!isWriter) {
          const userTeamId = user
            ? (await findUserTeamsInEvent(db, user.id, event.id))[0]?.team.id
            : undefined;
          const { solvedIds, countByCategory } = await teamSolveStats(
            db,
            userTeamId,
          );
          const previousId = await findPreviousPublishedChallenge(
            db,
            event.id,
            row,
          );
          const unlocked = isChallengeUnlocked(
            (row.config as ChallengeConfig).unlock,
            {
              now: new Date(),
              solvedChallengeIds: solvedIds,
              solvedCountByCategory: countByCategory,
              previousChallengeId: previousId,
            },
          );
          if (!unlocked) {
            throw app.httpErrors.notFound(
              `Challenge not found: ${req.params.challengeSlug}`,
            );
          }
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