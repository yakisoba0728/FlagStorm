/**
 * 이벤트(대회) API — 목록/생성/조회/수정 + 리더보드 위임 + JSON export (FR-O1, FR-P3).
 */
import { z } from 'zod';
import { asc, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import {
  EVENT_STATUS_TRANSITIONS,
  deepMergeConfig,
  mergeEventConfig,
  type CompetitionMode,
  type DeepPartial,
  type EventConfig,
  type ExportResponse,
  type LeaderboardResponse,
  type ScoringRule,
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
import { mapChallenge, mapEvent, mapScoringEvent, mapService, mapSubmission, mapTeam } from './mappers.js';
import { assertEventWriter, badRequest, findEventBySlug, findUserTeamsInEvent } from './helpers.js';
import { requireAuth, requireRole } from './auth.js';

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
      firstBloodBonus: z.number().int().optional(),
      secondBloodBonus: z.number().int().optional(),
      hintDefaultCost: z.number().int().min(0).optional(),
      decayDefault: decaySchema.optional(),
    })
    .optional(),
  attackDefense: z
    .object({
      checkIntervalSec: z.number().int().positive().optional(),
      defenseRatePerSec: z.number().positive().optional(),
      attackWeight: z.number().positive().optional(),
      defenseWeight: z.number().positive().optional(),
      downtimePenaltyPerMin: z.number().nonnegative().optional(),
      restartPolicy: z.enum(['unlimited', 'limited', 'auto']).optional(),
      maxRestarts: z.number().int().nonnegative().optional(),
      instanceTtl: z
        .object({
          idleStopMin: z.number().int().positive(),
          destroyHr: z.number().positive(),
        })
        .partial()
        .optional(),
    })
    .optional(),
  koth: z
    .object({
      holdRatePerSec: z.number().positive().optional(),
      captureToken: z
        .object({
          enabled: z.boolean(),
          ttlSec: z.number().int().positive(),
          bonus: z.number(),
        })
        .partial()
        .optional(),
      rotation: z
        .object({ enabled: z.boolean(), intervalMin: z.number().int().positive() })
        .partial()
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

/** RuleCondition (shared 타입) — field별 판별 유니온 zod 버전 */
const ruleConditionSchema = z.discriminatedUnion('field', [
  z.object({
    field: z.literal('category'),
    op: z.enum(['eq', 'in']),
    value: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  }),
  z.object({
    field: z.literal('points'),
    op: z.enum(['gte', 'lte', 'eq']),
    value: z.number(),
  }),
  z.object({
    field: z.literal('tag'),
    op: z.literal('eq'),
    value: z.string().min(1),
  }),
  z.object({
    field: z.literal('team'),
    op: z.literal('eq'),
    value: z.string().min(1),
  }),
  z.object({
    field: z.literal('timeWindow'),
    op: z.literal('within'),
    value: z.object({
      startMin: z.number().min(0),
      endMin: z.number().min(0).optional(),
    }),
  }),
  z.object({
    field: z.literal('count'),
    op: z.literal('gte'),
    value: z.number().int().min(0),
  }),
]);

/** RuleEffect (shared 타입) — type별 판별 유니온 zod 버전 */
const ruleEffectSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('add_points'), points: z.number().int() }),
  z.object({
    type: z.literal('multiply'),
    factor: z.number().min(0.1).max(10),
    applyTo: z.enum(['submission', 'team_total']),
  }),
  z.object({
    type: z.literal('set_bonus'),
    bonus: z.string().min(1),
    points: z.number().int(),
  }),
  z.object({ type: z.literal('decay_apply'), decay: decaySchema }),
  z.object({
    type: z.literal('notify'),
    channel: z.enum(['feed', 'announcement']),
    message: z.string().min(1).max(2000),
  }),
]);

const scoringRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean(),
  trigger: z.enum([
    'flag_submitted',
    'service_check_ok',
    'service_check_fail',
    'hill_captured',
    'hill_released',
    'phase_started',
    'time_elapsed',
    'manual',
  ]),
  conditions: z.array(ruleConditionSchema),
  effects: z.array(ruleEffectSchema),
  version: z.number().int().positive(),
});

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
  scoringRules: z.array(scoringRuleSchema).optional(),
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
    app.get('/events', async (req) => {
      const query = z
        .object({ status: z.enum(STATUSES).optional() })
        .safeParse(req.query);
      if (!query.success) throw badRequest(app, query.error);
      const rows = query.data.status
        ? await db
            .select()
            .from(events)
            .where(eq(events.status, query.data.status))
            .orderBy(desc(events.createdAt))
        : await db.select().from(events).orderBy(desc(events.createdAt));
      return { events: rows.map(mapEvent) };
    });

    // POST /api/events — 인증된 모든 역할 (생성자가 createdBy가 됨)
    app.post(
      '/events',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const parsed = createEventSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const config = mergeEventConfig(body.config as Partial<EventConfig> | undefined);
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
    app.get<{ Params: { slug: string } }>(
      '/events/:slug',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        return mapEvent(event);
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
        const nextConfig =
          body.config !== undefined
            ? mergeEventConfig(
                deepMergeConfig(
                  event.config as EventConfig,
                  body.config as DeepPartial<EventConfig>,
                ),
              )
            : (event.config as EventConfig);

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
        // ADR-004 내구성 — live/scoring 전이 시 리더보드 복원 + 스냅샷 스케줄링
        if (
          statusChanged &&
          (body.status === 'live' || body.status === 'scoring')
        ) {
          await deps.onEventWentLive?.(event.id);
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
        if (next === 'live' || next === 'scoring') {
          await deps.onEventWentLive?.(event.id);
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