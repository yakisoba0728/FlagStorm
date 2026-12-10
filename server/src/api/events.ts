/**
 * 이벤트(대회) API — 목록/생성/조회/수정 + 리더보드 위임 + JSON export (FR-O1, FR-P3).
 */
import { z } from 'zod';
import { and, asc, desc, eq, inArray, or, type SQL } from 'drizzle-orm';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import {
  EVENT_STATUS_TRANSITIONS,
  deepMergeConfig,
  mergeEventConfig,
  rangeQuotaInputSchema,
  scoringRuleInputSchema,
  trainingPathInputSchema,
  type CompetitionMode,
  type DeepPartial,
  type EventConfig,
  type EventStatus,
  type ExportResponse,
  type LeaderboardResponse,
  type ScoringRule,
  type User,
} from '@flagstorm/shared';
import {
  auditLog,
  challenges,
  events,
  hills,
  scoringEvents,
  services,
  submissions,
  teamMembers,
  teams,
  users,
} from '../db/schema.js';
import type { AppDeps, AppOptions } from '../app.js';
import {
  mapChallenge,
  mapEvent,
  mapEventForPublic,
  mapScoringEvent,
  mapService,
  mapSubmission,
  mapTeam,
} from './mappers.js';
import { assertEventWriter, badRequest, findEventBySlug, findUserTeamsInEvent } from './helpers.js';
import { requireAuth, requireRole } from './auth.js';
import { hasReDoSRisk } from '../engines/jeopardy.js';

const MODES = [
  'jeopardy',
  'attack_defense',
  'koth',
  'hybrid',
  'cyber_range',
  'training',
] as const satisfies ReadonlyArray<CompetitionMode>;

const STATUSES = [
  'draft',
  'published',
  'live',
  'scoring',
  'finished',
  'archived',
] as const satisfies ReadonlyArray<keyof typeof EVENT_STATUS_TRANSITIONS>;

export const EVENT_SLUG_RE = /^[a-z0-9-]{3,40}$/;

/**
 * 비라이터(관전 모드)에게 목록에서 기본 노출되는 상태 (NFR-6).
 * draft/archived는 숨겨진다 — 작성자/organizer/admin은 전체 상태를 볼 수 있다.
 */
const PUBLIC_LIST_STATUSES = [
  'published',
  'live',
  'scoring',
  'finished',
] as const satisfies ReadonlyArray<EventStatus>;

/** 역할 기반 이벤트 라이터: organizer/admin (생성자 판정은 isEventWriter 참고) */
function isWriterRole(user: User | null | undefined): boolean {
  return user?.role === 'organizer' || user?.role === 'admin';
}

/**
 * 이벤트 쓰기 권한 — assertEventWriter와 동일한 술어(읽기 경로 형태 프로젝션용):
 * organizer/admin 역할 또는 이벤트 생성자. 비라이터에는 축소된 공개 형태를 반환한다.
 */
function isEventWriter(
  user: User | null | undefined,
  event?: { createdBy: string },
): boolean {
  if (!user) return false;
  if (isWriterRole(user)) return true;
  return event ? event.createdBy === user.id : false;
}

export const decaySchema = z.object({
  type: z.enum(['none', 'linear', 'step']),
  params: z
    .object({
      pointsPerHour: z.number().positive().optional(),
      stepPoints: z.number().positive().optional(),
      intervalMin: z.number().positive().optional(),
    })
    .optional(),
});

/** events.config 부분 검증 — mergeEventConfig가 기본값을 채운다 */
export const eventConfigSchema = z.object({
  teamPlay: z.enum(['team', 'individual', 'both']).optional(),
  jeopardy: z
    .object({
      flagNormalization: z
        .object({ trim: z.boolean(), caseInsensitive: z.boolean() })
        .partial()
        .optional(),
      // 범위 경계는 shared eventConfigInputSchema와 정렬 (scoring-b M3 —
      // mergeEventConfig ZodError가 500이 되지 않도록 로컬 게이트가 먼저
      // 동일한 범위를 강제한다)
      firstBloodBonus: z.number().int().min(0).max(100000).optional(),
      secondBloodBonus: z.number().int().min(0).max(100000).optional(),
      hintDefaultCost: z.number().int().min(0).max(100000).optional(),
      decayDefault: decaySchema.optional(),
      // FR-J10 — 힌트 환불 정책 (기본 'none': 환불 없음)
      hintRefundPolicy: z.enum(['none', 'full']).optional(),
    })
    .optional(),
  attackDefense: z
    .object({
      // 범위 경계는 shared eventConfigInputSchema와 정렬 (scoring-b M3)
      checkIntervalSec: z.number().int().min(5).max(3600).optional(),
      defenseRatePerSec: z.number().int().min(1).max(10000).optional(),
      attackWeight: z.number().positive().max(100).optional(),
      defenseWeight: z.number().positive().max(100).optional(),
      downtimePenaltyPerMin: z.number().int().min(0).max(10000).optional(),
      restartPolicy: z.enum(['unlimited', 'limited', 'auto']).optional(),
      maxRestarts: z.number().int().min(1).max(1000).optional(),
      instanceTtl: z
        .object({
          idleStopMin: z.number().int().min(1).max(1440),
          destroyHr: z.number().int().min(1).max(168),
        })
        .partial()
        .optional(),
      // M2 공격 채점 확장 (H-1/Finding 4) — 요청 스키마에서 제거된 basePoints를
      // 이벤트 설정에서 파생 + 증거 자동 검증 (공격 제출 핸들러 소비)
      basePointsPerAttack: z.number().int().min(1).max(100000).optional(),
      // FR-A11 — 자사 서비스 공격 정책 (미지정 시 라우트 기본값 half_points)
      ownServiceFlagPolicy: z.enum(['reject', 'half_points']).optional(),
      // 보안 리뷰 M-2(fail-open 수정): 설정 시점 정규식 검증 — 잘못된 패턴은
      // 400으로 거부되어 유효하지 않은 정규식이 이벤트 설정에 영속되지 않는다.
      // (공격 제출 시점의 fail-closed 처리는 services.ts 공격 핸들러가 담당)
      // security M-2: 유효성 외에 ReDoS 위험 패턴(중첩 수량사/모호한 선택지)도
      // 거부한다 — attackEvidenceRegex는 공격 제출마다 synchronous test되는
      // 패턴이므로 catastrophic backtracking 시 이벤트 루프_blocking 위험.
      // 판정 휴리스틱은 엔진(engines/jeopardy.ts hasReDoSRisk)과 단일 진실
      // 원천을 공유한다.
      attackEvidenceRegex: z
        .string()
        .min(1)
        .max(500)
        .refine(
          (value) => {
            try {
              new RegExp(value);
            } catch {
              return false;
            }
            return !hasReDoSRisk(value);
          },
          'attackEvidenceRegex must be a valid regular expression without catastrophic backtracking risk (e.g. avoid nested quantifiers like (a+)+)',
        )
        .optional(),
      // M-2: 공격/재시작 팀당 레이트 리밋 (미지정 시 라우트 기본값)
      rateLimits: z
        .object({
          attacksPerMinPerTeam: z.number().int().positive().max(10000).optional(),
          restartsPerMinPerTeam: z.number().int().positive().max(10000).optional(),
        })
        .optional(),
    })
    .optional(),
  koth: z
    .object({
      // 범위 경계는 shared eventConfigInputSchema와 정렬 (scoring-b M3 —
      // 음수 bonus 같은 비정상 값은 설정 시점 400)
      holdRatePerSec: z.number().int().min(1).max(10000).optional(),
      captureToken: z
        .object({
          enabled: z.boolean(),
          ttlSec: z.number().int().min(10).max(86400),
          bonus: z.number().int().min(0).max(100000),
        })
        .partial()
        .optional(),
      rotation: z
        .object({
          enabled: z.boolean(),
          intervalMin: z.number().int().min(1).max(10080),
        })
        .partial()
        .optional(),
      // FR-K8: AFK 홀더 자동 해제 유예 기간(분) — 미지정 시 워커 기본 10분
      autoReleaseGraceMin: z.number().int().positive().max(1440).optional(),
      // M-2: 캡처 팀당 레이트 리밋 (미지정 시 라우트 기본값)
      rateLimits: z
        .object({
          capturesPerMinPerTeam: z.number().int().positive().max(10000).optional(),
        })
        .optional(),
    })
    .optional(),
  // 하이브리드 페이즈 (FR-H1..H5) — shared eventConfigInputSchema와 동일 형태.
  // 누락 시 zod가 unknown 키를 strip해 config.hybrid가 PATCH로 설정되지
  // 않는다 (phases.ts가 event.config.hybrid.autoAdvance를 읽는다).
  hybrid: z
    .object({
      aggregateStrategy: z
        .enum(['sum', 'weighted', 'carry_forward', 'replacement'])
        .optional(),
      autoAdvance: z.boolean().optional(),
    })
    .optional(),
  // M5 Cyber Range (FR-C1..C4) — shared eventConfigInputSchema와 동일 형태
  // (부분 지정 허용, 기본값은 mergeEventConfig/DEFAULT_EVENT_CONFIG이 채움)
  cyberRange: z
    .object({
      instanceTtl: z
        .object({
          idleStopMin: z.number().int().min(1).max(1440).optional(),
          destroyHr: z.number().int().min(1).max(168).optional(),
        })
        .optional(),
      maxConcurrentEnvironments: z.number().int().min(1).max(1000).optional(),
      quotas: rangeQuotaInputSchema.optional(),
      overrunPolicy: z.enum(['restart', 'destroy', 'notify']).optional(),
      scoring: z
        .object({
          enabled: z.boolean().optional(),
          uptimeBonusPerHour: z.number().int().min(0).max(100000).optional(),
          quotaPenaltyPoints: z.number().int().min(0).max(100000).optional(),
        })
        .optional(),
    })
    .optional(),
  // M5 Training (FR-T1..T5) — shared eventConfigInputSchema와 동일 형태
  // (경로는 이벤트 콘텐츠이므로 설정 내 저장)
  training: z
    .object({
      paths: z.array(trainingPathInputSchema).max(200).optional(),
      hintPolicy: z.enum(['free', 'cost_xp']).optional(),
      xpCurve: z
        .object({
          levelThresholds: z
            .array(z.number().int().min(0).max(10000000))
            .min(1)
            .max(20)
            .optional(),
        })
        .optional(),
      excludeFromAggregate: z.boolean().optional(),
      // 보안 리뷰 M-2(training scoping): 진행 advance 엔드포인트의 사용자당
      // 분당 레이트 리밋 오버라이드 (미지정 시 라우트 기본값 60)
      rateLimits: z
        .object({
          advancesPerMinPerUser: z.number().int().positive().max(10000).optional(),
        })
        .optional(),
    })
    .optional(),
  rateLimits: z
    .object({
      submissionsPerMinPerTeam: z.number().int().positive(),
    })
    .partial()
    .optional(),
});

// 채점 규칙 검증은 shared의 scoringRuleInputSchema를 사용한다 (m4 통합):
// 로컬 스키마는 priority/limits/emit_trigger 필드가 없어 PATCH 시 유실되는
// 결함이 있었다. decaySchema는 jeopardy 설정(decayDefault)에서 계속
// 사용되므로 유지한다.

/** PATCH /api/events/:slug/status 전용 본문 */
const statusSchema = z.object({ status: z.enum(STATUSES) });

const createEventSchema = z.object({
  slug: z.string().regex(EVENT_SLUG_RE, 'slug must match ^[a-z0-9-]{3,40}$'),
  name: z.string().min(1).max(200),
  description: z.string().max(20000).optional(),
  modes: z.array(z.enum(MODES)).min(1),
  config: eventConfigSchema.optional(),
  defaultLocale: z.enum(['ko', 'en']).optional(),
  eventDomain: z.string().min(1).max(253).optional(),
  startsAt: z.string().datetime().optional(),
  endsAt: z.string().datetime().optional(),
});

const patchEventSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(20000).nullable().optional(),
  modes: z.array(z.enum(MODES)).min(1).optional(),
  config: eventConfigSchema.optional(),
  // m4 통합: shared 확장 스키마 — priority/limits/emit_trigger 보존
  scoringRules: z.array(scoringRuleInputSchema).optional(),
  defaultLocale: z.enum(['ko', 'en']).optional(),
  eventDomain: z.string().min(1).max(253).nullable().optional(),
  startsAt: z.string().datetime().nullable().optional(),
  endsAt: z.string().datetime().nullable().optional(),
  status: z.enum(STATUSES).optional(),
});

/** 이벤트 생성/조회/수정 + 리더보드 위임 + export */
export function eventRoutes(deps: AppDeps, _options: AppOptions): FastifyPluginAsync {
  const { db } = deps;

  return async function eventPlugin(app: FastifyInstance) {
    // GET /api/events?status=... — 공개 읽기 (관전 모드, 비로그인 허용)
    // NFR-6: 비라이터(비로그인/player/author)에게 draft/archived를 숨긴다 —
    // 기본 노출은 공개 상태만. 생성자는 자기 이벤트를 상태와 무관하게 볼 수 있고,
    // 비라이터에는 축소된 공개 형태(mapEventForPublic)를 반환한다.
    app.get('/events', async (req) => {
      const query = z
        .object({ status: z.enum(STATUSES).optional() })
        .safeParse(req.query);
      if (!query.success) throw badRequest(app, query.error);
      const user = req.user;
      const requested = query.data.status;
      const conditions: Array<SQL | undefined> = [];
      if (requested) conditions.push(eq(events.status, requested));
      if (!isWriterRole(user)) {
        const publicOnly = inArray(events.status, [...PUBLIC_LIST_STATUSES]);
        conditions.push(
          user ? or(publicOnly, eq(events.createdBy, user.id)) : publicOnly,
        );
      }
      const where = and(...conditions);
      const rows = where
        ? await db
            .select()
            .from(events)
            .where(where)
            .orderBy(desc(events.createdAt))
        : await db.select().from(events).orderBy(desc(events.createdAt));
      // 비라이터: 축소된 공개 형태 / 라이터(organizer/admin·생성자): 전체 형태
      return {
        events: rows.map((row) => mapEventForPublic(row, isEventWriter(user, row))),
      };
    });

    // POST /api/events — 이벤트 생성은 organizer/admin 전용 (보안 라운드2 F4).
    // 새 이벤트는 기본 published로 참가자에게 즉시 노출되므로, 임의 인증
    // 사용자가 검토 없이 이벤트를 생성/게시할 수 없도록 역할 게이트를 둔다.
    // 생성자는 createdBy가 되고, 생성은 감사 로그(event.created)에 기록된다.
    // 하위 리소스(팀/문제/공지 등) 쓰기는 각 라우트의 기존 게이트
    // (requireAuth + assertEventWriter)가 그대로 적용된다.
    app.post(
      '/events',
      { preHandler: requireRole(app, ['organizer', 'admin']) },
      async (req, reply) => {
        const parsed = createEventSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        // scoring-b M3 — mergeEventConfig(shared Zod 스키마)의 ZodError를
        // 400으로 매핑한다. 로컬 eventConfigSchema가 1차 게이트지만 경계
        // 오차가 있으면 500이 된다 (예: rateLimits 상한 초과).
        let config: EventConfig;
        try {
          config = mergeEventConfig(body.config as Partial<EventConfig> | undefined);
        } catch (err) {
          if (err instanceof z.ZodError || (err as { name?: string }).name === 'ZodError') {
            throw badRequest(app, err as z.ZodError);
          }
          throw err;
        }
        let row;
        try {
          [row] = await db
            .insert(events)
            .values({
              slug: body.slug,
              name: body.name,
              description: body.description ?? null,
              modes: body.modes,
              config,
              defaultLocale: body.defaultLocale ?? 'ko',
              eventDomain: body.eventDomain ?? null,
              startsAt: body.startsAt ? new Date(body.startsAt) : null,
              endsAt: body.endsAt ? new Date(body.endsAt) : null,
              // M1 gap: 새 이벤트는 참가자에게 즉시 노출 — 생성 기본값은 공개
              // 상태 'published' (FR-O1 라이프사이클 draft→published→live→...
              // 에서 draft는 작성 준비 단계; 운영자는 PATCH로 언제든 조정 가능).
              status: 'published',
              createdBy: user.id,
            })
            .returning();
        } catch (err) {
          if ((err as { code?: string }).code === '23505') {
            throw app.httpErrors.conflict(`Event slug already exists: ${body.slug}`);
          }
          throw err;
        }
        await db.insert(auditLog).values({
          eventId: row.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'event.created',
          after: mapEvent(row) as unknown as Record<string, unknown>,
        });
        return reply.code(201).send(mapEvent(row));
      },
    );

    // GET /api/events/:slug — 공개 읽기 (관전 모드)
    // NFR-6: draft 이벤트는 비라이터에게 404 (존재 자체를 노출하지 않는다).
    // 비라이터에는 축소된 공개 형태, 라이터(organizer/admin·생성자)에는 전체 형태.
    app.get<{ Params: { slug: string } }>(
      '/events/:slug',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        const writer = isEventWriter(user, event);
        if (event.status === 'draft' && !writer) {
          throw app.httpErrors.notFound(`Event not found: ${req.params.slug}`);
        }
        return mapEventForPublic(event, writer);
      },
    );

    // PATCH /api/events/:slug — organizer/admin 또는 생성자
    app.patch<{ Params: { slug: string } }>(
      '/events/:slug',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const parsed = patchEventSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        // 상태 전이 검증 (FR-O1) — 허용 전이가 아니면 409
        let statusChanged = false;
        if (body.status !== undefined && body.status !== event.status) {
          const allowed = EVENT_STATUS_TRANSITIONS[event.status];
          if (!allowed.includes(body.status)) {
            throw app.httpErrors.conflict(
              `Invalid status transition: ${event.status} -> ${body.status} (allowed: ${allowed.join(', ') || 'none'})`,
            );
          }
          statusChanged = true;
        }

        // 중첩 부분 패치 — 기존 config에 deep-merge 후 기본값 채움
        // (scoring-b M3 — mergeEventConfig ZodError는 400으로 매핑, POST와 동일)
        let nextConfig: EventConfig = event.config as EventConfig;
        if (body.config !== undefined) {
          try {
            nextConfig = mergeEventConfig(
              deepMergeConfig(
                event.config as EventConfig,
                body.config as DeepPartial<EventConfig>,
              ),
            );
          } catch (err) {
            if (
              err instanceof z.ZodError ||
              (err as { name?: string }).name === 'ZodError'
            ) {
              throw badRequest(app, err as z.ZodError);
            }
            throw err;
          }
        }

        const updates: Partial<typeof events.$inferInsert> = { updatedAt: new Date() };
        if (body.name !== undefined) updates.name = body.name;
        if (body.description !== undefined) updates.description = body.description;
        if (body.modes !== undefined) updates.modes = body.modes;
        if (body.config !== undefined) updates.config = nextConfig;
        if (body.scoringRules !== undefined) updates.scoringRules = body.scoringRules as ScoringRule[];
        if (body.defaultLocale !== undefined) updates.defaultLocale = body.defaultLocale;
        if (body.eventDomain !== undefined) updates.eventDomain = body.eventDomain;
        if (body.startsAt !== undefined) updates.startsAt = body.startsAt ? new Date(body.startsAt) : null;
        if (body.endsAt !== undefined) updates.endsAt = body.endsAt ? new Date(body.endsAt) : null;
        if (body.status !== undefined) updates.status = body.status;

        const before = mapEvent(event);
        const [row] = await db
          .update(events)
          .set(updates)
          .where(eq(events.id, event.id))
          .returning();
        const after = mapEvent(row);
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: statusChanged ? 'event.status_change' : 'event.updated',
          before: before as unknown as Record<string, unknown>,
          after: after as unknown as Record<string, unknown>,
        });
        // ADR-004 내구성 — live/scoring 전이 시 리더보드 복원 + 스냅샷 스케줄링.
        // 관측성 M-2: 훅 실패(Redis 블리프 등)가 전이를 실패시키지 않는다 —
        // 상태 업데이트+감사 로그는 이미 커밋됐으므로 500을 내면 재시도도
        // no-op early return으로 훅이 재실행되지 않는다. 실패는 로그로 남기고
        // 전이는 성공 처리한다 (복구: 지속적 스윕이 워커 없는 live/scoring
        // 이벤트에 ensureDurable을 재호출하는 경로가 담당 — index.ts 권장).
        if (
          statusChanged &&
          (body.status === 'live' || body.status === 'scoring')
        ) {
          try {
            await deps.onEventWentLive?.(event.id);
          } catch (err) {
            req.log.warn(
              { err, eventId: event.id },
              'onEventWentLive hook failed — event may lack workers until durable bootstrap is retried',
            );
          }
        }
        return after;
      },
    );

    // GET /api/events/:slug/leaderboard — 공개 읽기 (관전 모드)
    // Stream C 리더보드 서비스에 위임; myTeam은 인증 사용자에게만
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/leaderboard',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const myTeamId = req.user
          ? (await findUserTeamsInEvent(db, req.user.id, event.id))[0]?.team.id
          : undefined;
        const lb = await deps.leaderboard.getLeaderboard(event.slug, myTeamId);
        const response: LeaderboardResponse = {
          eventId: event.id,
          updatedAt: lb.updatedAt,
          entries: lb.entries,
          myTeam: lb.myTeam,
        };
        return response;
      },
    );

    // PATCH /api/events/:slug/status — 전용 상태 전이 (Stream D 경로 계약)
    app.patch<{ Params: { slug: string } }>(
      '/events/:slug/status',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const parsed = statusSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const next = parsed.data.status;
        // 동일 상태로의 전이는 no-op (감사 로그 없음)
        if (next === event.status) return mapEvent(event);

        const allowed = EVENT_STATUS_TRANSITIONS[event.status];
        if (!allowed.includes(next)) {
          throw app.httpErrors.conflict(
            `Invalid status transition: ${event.status} -> ${next} (allowed: ${allowed.join(', ') || 'none'})`,
          );
        }
        const before = mapEvent(event);
        const [row] = await db
          .update(events)
          .set({ status: next, updatedAt: new Date() })
          .where(eq(events.id, event.id))
          .returning();
        const after = mapEvent(row);
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'event.status_change',
          before: { status: before.status },
          after: { status: after.status },
        });
        // ADR-004 내구성 — live/scoring 전이 시 리더보드 복원 + 스냅샷 스케줄링
        // (관측성 M-2: 훅 실패는 전이를 실패시키지 않는다 — PATCH /:slug와 동일)
        if (next === 'live' || next === 'scoring') {
          try {
            await deps.onEventWentLive?.(event.id);
          } catch (err) {
            req.log.warn(
              { err, eventId: event.id },
              'onEventWentLive hook failed — event may lack workers until durable bootstrap is retried',
            );
          }
        }
        return after;
      },
    );

    // GET /api/events/:slug/export — 전체 이벤트 JSON export (FR-P3)
    // PII(팀원 이메일) 포함 — organizer/admin 전용
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/export',
      { preHandler: requireRole(app, ['organizer', 'admin']) },
      async (req): Promise<ExportResponse> => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const teamRows = await db.select().from(teams).where(eq(teams.eventId, event.id)).orderBy(asc(teams.createdAt));
        const teamIds = teamRows.map((t) => t.id);
        const [challengeRows, memberRows, seRows, subRows, serviceRows, hillRows] = await Promise.all([
          db.select().from(challenges).where(eq(challenges.eventId, event.id)).orderBy(asc(challenges.sortOrder)),
          teamIds.length
            ? db.select().from(teamMembers).where(inArray(teamMembers.teamId, teamIds))
            : Promise.resolve([]),
          db.select().from(scoringEvents).where(eq(scoringEvents.eventId, event.id)).orderBy(asc(scoringEvents.id)),
          db.select().from(submissions).where(eq(submissions.eventId, event.id)).orderBy(asc(submissions.createdAt)),
          db.select().from(services).where(eq(services.eventId, event.id)).orderBy(asc(services.createdAt)),
          db.select().from(hills).where(eq(hills.eventId, event.id)).orderBy(asc(hills.createdAt)),
        ]);
        const userIds = [...new Set(memberRows.map((m) => m.userId))];
        const userRows = userIds.length
          ? await db.select().from(users).where(inArray(users.id, userIds))
          : [];
        const usersById = new Map(userRows.map((u) => [u.id, u]));
        const membersByTeam = new Map<
          string,
          Array<{ user: { id: string; displayName: string; email: string }; role: string; joinedAt: string }>
        >();
        for (const m of memberRows) {
          const u = usersById.get(m.userId);
          if (!u) continue;
          const list = membersByTeam.get(m.teamId) ?? [];
          list.push({
            user: { id: u.id, displayName: u.displayName, email: u.email },
            role: m.role,
            joinedAt: m.joinedAt.toISOString(),
          });
          membersByTeam.set(m.teamId, list);
        }
        return {
          schemaVersion: 1,
          exportedAt: new Date().toISOString(),
          event: mapEvent(event),
          challenges: challengeRows.map(mapChallenge),
          teams: teamRows.map((t) => ({ ...mapTeam(t), members: membersByTeam.get(t.id) ?? [] })),
          scoringEvents: seRows.map(mapScoringEvent),
          submissions: subRows.map(mapSubmission),
          services: serviceRows.map(mapService),
          hills: hillRows.map((h) => ({
            id: h.id,
            eventId: h.eventId,
            name: h.name,
            description: h.description,
            captureCondition: h.captureCondition as ExportResponse['hills'][number]['captureCondition'],
            holdRatePerSec: h.holdRatePerSec,
            maxOwners: h.maxOwners,
            config: h.config as Record<string, unknown>,
            status: h.status,
            createdAt: h.createdAt.toISOString(),
          })),
        };
      },
    );
  };
}