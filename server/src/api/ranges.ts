/**
 * Cyber Range API — 레인지 템플릿 CRUD + 팀 레인지 라이프사이클 (FR-C1..C4).
 *
 * 패턴은 services.ts를 따른다: zod 검증 → 인증 가드(requireAuth) → 이벤트
 * 쓰기 권한(assertEventWriter) 또는 팀 소유권 → 감사 로그(auditLog).
 *
 * 설계 (docs/05-m5-plan.md §3.1):
 * - 레인지 환경은 기존 instances 테이블(kind='range') + InstanceManager
 *   라이프사이클을 재사용한다 — 새 라이프사이클 엔진 없음.
 * - 템플릿은 버전 관리된다(FR-C1): PATCH 시 version 증가, 인스턴스는 생성 시
 *   resolved 스펙을 instances.spec_snapshot에 고정(프로퍼즈 컬럼 — Wave 2
 *   ALTER). 템플릿 업데이트는 실행 중 환경에 영향이 없고, reset_latest가
 *   현재 템플릿에서 재해결한다.
 * - 액션 감사: `range.environment.{start|stop|reset|snapshot|destroy}`(FR-C2),
 *   템플릿 감사: `range.template.{created|updated}`.
 * - 쿼터: 팀별 동시 환경 수는 maxConcurrentEnvironments로 생성 시 강제
 *   (초과 409), 노드별 쿼터는 프로바이더 리소스 제한으로 위임(FR-C3).
 *
 * [워커/와이어링 가이드 — index.ts 통합 시, 이 파일은 index.ts를 수정하지 않는다]
 *
 *   // 1) 프로바이더 + 매니저 생성 (서비스 부트스트랩과 공유)
 *   const provider = new DockerProvider();   // 또는 new LocalProvider()
 *   const instanceManager = new InstanceManager(provider, drizzleInstanceStore(db));
 *   // 2) 라우트 등록 (편의 래퍼):
 *   registerRangesRoutes(app, { ...deps, instanceManager, provider });
 *
 *   // 3) 레인지 TTL: TtlReclaimWorker가 이미 인스턴스 전체를 회수한다.
 *   //    레인지 기본 TTL은 이벤트 설정 cyberRange.instanceTtl(기본 60분/12시간)
 *   //    — 워커 호출 시 ttl 인자로 전달하면 된다 (§3.1.2).
 *
 * [스키마 의존 — Wave 2 통합 시]
 * - 신규 테이블: range_templates, training_progress, badges, user_badges,
 *   backup_snapshots (m5-types.ts의 로컬 Drizzle 정의 → schema.ts로 프로모션).
 * - ALTER: instances에 spec_snapshot jsonb Nullable 컬럼 (버전 고정 스냅샷).
 *   이 파일의 writeSpecSnapshot은 해당 컬럼 존재를 전제로 한다.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { InstanceKind } from '@flagstorm/shared';
import {
  auditLog,
  events,
  instances,
  scoringEvents,
  teams,
  type EventRow,
} from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { AppDeps } from '../app.js';
import type { InstanceManager, InstanceSpec, RunnerProvider } from '../providers/index.js';
import {
  assertEventReadable,
  assertEventWriter,
  badRequest,
  findEventBySlug,
  findUserTeamsInEvent,
} from './helpers.js';
import { requireAuth } from './auth.js';
import {
  getCyberRangeConfig,
  rangeTemplateBodySchema,
  rangeTemplateStatusSchema,
  templateNodeToSpec,
} from '../engines/cyberRange.js';
import type {
  CyberRangeConfig,
  RangeEnvironmentAction,
  RangeEnvironmentView,
  RangeNode,
  RangeObjective,
  RangeQuota,
  RangeSnapshotResult,
  RangeTemplateRow,
  RangeTemplateView,
} from './m5-types.js';
import { rangeTemplates } from './m5-types.js';

// ─────────────────────────────────────────────
// 의존성 확장 (app.ts 미수정 — 교차 타입으로 주입 지점 제공)
// ─────────────────────────────────────────────

/**
 * 프로퍼즈 프로바이더 확장 메서드 (plan §3.1.2 snapshotInstance).
 * 선택 메서드 패턴 미러링 (providers/types.ts의 stopInstance?) — 미구현
 * 프로바이더는 메타데이터 전용 스냅샷으로 폴백한다.
 */
export type SnapshotCapableProvider = RunnerProvider & {
  snapshotInstance?(id: string): Promise<RangeSnapshotResult>;
};

/**
 * ranges 라우트가 소비하는 의존성 — AppDeps + 선택적 InstanceManager/프로바이더.
 * 통합 시: `{ ...deps, instanceManager: new InstanceManager(provider, drizzleInstanceStore(db)), provider }`.
 * instanceManager가 없으면 환경 행만 관리한다 (프로바이더 지연 생성 생략).
 * provider가 있으면 스냅샷/엔드포인트 조회에 사용된다.
 */
export type RangesDeps = AppDeps & {
  instanceManager?: InstanceManager;
  provider?: SnapshotCapableProvider;
};

// ─────────────────────────────────────────────
// Zod 스키마 (요청 본문)
// ─────────────────────────────────────────────

/** PATCH /range/templates/:id 본문 — 부분 업데이트 (모두 선택) */
const patchRangeTemplateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).nullish(),
  topology: z.array(rangeTemplateBodySchema.shape.topology.element).min(1).max(32).optional(),
  quotas: rangeTemplateBodySchema.shape.quotas.optional(),
  objectives: z.array(rangeTemplateBodySchema.shape.objectives.element).max(64).optional(),
  status: rangeTemplateStatusSchema.optional(),
});

/** POST /events/:slug/range/environments 본문 — 템플릿 참조 (id 또는 slug) */
const createRangeEnvironmentSchema = z
  .object({
    templateId: z.string().uuid().optional(),
    templateSlug: z.string().min(1).max(100).optional(),
    /** 환경 이름 오버라이드 (미지정 시 템플릿 slug 기반) */
    name: z.string().min(1).max(200).optional(),
  })
  .refine((b) => b.templateId !== undefined || b.templateSlug !== undefined, {
    message: 'templateId or templateSlug is required',
  });

/** POST /range/environments/:id/actions 본문 */
const rangeActionSchema = z.object({
  action: z.enum([
    'start',
    'stop',
    'reset',
    'reset_latest',
    'snapshot',
    'destroy',
  ] satisfies RangeEnvironmentAction[]),
});

// ─────────────────────────────────────────────
// 헬퍼
// ─────────────────────────────────────────────

/** 템플릿 행 → API 뷰 (날짜 ISO 변환) */
export function mapRangeTemplate(row: RangeTemplateRow): RangeTemplateView {
  return {
    id: row.id,
    eventId: row.eventId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    version: row.version,
    topology: row.topology as RangeNode[],
    quotas: row.quotas as RangeQuota,
    objectives: row.objectives as RangeObjective[],
    status: row.status as RangeTemplateView['status'],
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * spec_snapshot 쓰기 (프로퍼즈 컬럼 — Wave 2 ALTER).
 * 스키마에 컬럼이 추가되기 전에는 Drizzle 타입이 몰라므로 부분 insert
 * 캐스트로 기록한다. 컬럼 추가 후에도 동일하게 동작한다.
 */
async function writeSpecSnapshot(
  db: Db,
  instanceId: string,
  snapshot: Record<string, unknown>,
): Promise<void> {
  await db
    .update(instances)
    .set({ specSnapshot: snapshot } as Partial<typeof instances.$inferInsert>)
    .where(eq(instances.id, instanceId));
}

/** 레인지 환경 스택 — 인스턴스 행 + 템플릿 + 목표 진행 뷰 */
async function buildEnvironmentView(
  db: Db,
  deps: RangesDeps,
  row: typeof instances.$inferSelect,
  endpoint: string | null,
): Promise<RangeEnvironmentView> {
  // 템플릿 역참조 (refId = 템플릿 id)
  let template: RangeTemplateRow | null = null;
  if (row.refId) {
    template =
      (await db
        .select()
        .from(rangeTemplates)
        .where(eq(rangeTemplates.id, row.refId))
        .then((rows) => rows[0] ?? null)) ?? null;
  }

  // 목표 진행 — 원장의 RANGE_OBJECTIVE_POINT 이벤트 폴드
  const objectiveRows = await db
    .select()
    .from(scoringEvents)
    .where(
      and(
        eq(scoringEvents.eventId, row.eventId),
        eq(scoringEvents.teamId, row.teamId),
        eq(scoringEvents.type, 'RANGE_OBJECTIVE_POINT'),
      ),
    );
  const completedIds = new Set(
    objectiveRows.map((se) => {
      const subject = se.subject as Record<string, unknown>;
      return typeof subject.objectiveId === 'string' ? subject.objectiveId : '';
    }),
  );
  const objectives = (template?.objectives as RangeObjective[] | undefined)
    ?.map((o) => ({
      id: o.id,
      title: o.title,
      points: o.points,
      completed: completedIds.has(o.id),
    })) ?? [];

  // 레인지 점수 — 이 팀의 모든 RANGE_* 이벤트 합 (breakdown.range 폴드)
  const rangeRows = await db
    .select({ pointsDelta: scoringEvents.pointsDelta })
    .from(scoringEvents)
    .where(
      and(
        eq(scoringEvents.eventId, row.eventId),
        eq(scoringEvents.teamId, row.teamId),
        inArray(scoringEvents.type, [
          'RANGE_OBJECTIVE_POINT',
          'RANGE_UPTIME_BONUS',
          'RANGE_QUOTA_PENALTY',
        ]),
      ),
    );
  const rangeScore = rangeRows.reduce((sum, r) => sum + r.pointsDelta, 0);

  return {
    instance: {
      id: row.id,
      eventId: row.eventId,
      teamId: row.teamId,
      provider: row.provider,
      kind: row.kind,
      status: row.status,
      endpoint,
      lastAccessedAt: row.lastAccessedAt ? row.lastAccessedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    },
    template: template
      ? {
          id: template.id,
          slug: template.slug,
          name: template.name,
          version: template.version,
        }
      : null,
    specSnapshot:
      (row as { specSnapshot?: Record<string, unknown> }).specSnapshot ?? null,
    objectives,
    rangeScore,
  };
}

/** 환경 소유자/조직자 권한 — 팀 멤버(소유) 또는 이벤트 작성자/organizer/admin */
async function assertCanManageEnvironment(
  db: Db,
  app: FastifyInstance,
  user: NonNullable<FastifyRequest['user']>,
  event: EventRow,
  teamId: string,
): Promise<void> {
  const isWriter =
    user.role === 'organizer' ||
    user.role === 'admin' ||
    event.createdBy === user.id;
  if (isWriter) return;
  const userTeams = await findUserTeamsInEvent(db, user.id, event.id);
  const isOwner = userTeams.some((ut) => ut.team.id === teamId);
  if (!isOwner) {
    throw app.httpErrors.forbidden(
      'Requires organizer/admin, event creator, or owning team membership',
    );
  }
}

/** 환경의 프로바이더 엔드포인트 best-effort 조회 */
async function resolveEndpoint(
  deps: RangesDeps,
  providerRef: string | null,
): Promise<string | null> {
  if (!deps.provider || !providerRef) return null;
  try {
    const handle = await deps.provider.getInstance(providerRef);
    return handle?.endpoint ?? null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────
// 라우트 플러그인
// ─────────────────────────────────────────────

/**
 * 레인지 라우트 — services.ts와 동일한 플러그인 팩토리 패턴.
 * 등록: `app.register(rangesRoutes(deps), { prefix: '/api' })`
 * (편의 래퍼: registerRangesRoutes).
 */
export function rangesRoutes(deps: RangesDeps): FastifyPluginAsync {
  const { db } = deps;

  return async function rangesPlugin(app: FastifyInstance) {
    /** 이벤트(+플랫폼 라이브러리)에서 템플릿 조회 — slug 또는 uuid */
    async function findTemplate(
      event: EventRow,
      param: string,
    ): Promise<RangeTemplateRow | null> {
      const row = await db
        .select()
        .from(rangeTemplates)
        .where(
          and(
            eq(rangeTemplates.eventId, event.id),
            sql`(${rangeTemplates.slug} = ${param} OR ${rangeTemplates.id}::text = ${param})`,
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (row) return row;
      // 플랫폼 라이브러리 템플릿 (eventId null)
      return db
        .select()
        .from(rangeTemplates)
        .where(
          and(
            sql`${rangeTemplates.eventId} IS NULL`,
            sql`(${rangeTemplates.slug} = ${param} OR ${rangeTemplates.id}::text = ${param})`,
          ),
        )
        .then((rows) => rows[0] ?? null);
    }

    /** 레인지 환경 인스턴스 스펙 팩토리 — 템플릿 프라이머리 노드에서 재해결 */
    function specFactoryFor(
      event: EventRow,
      teamId: string,
      template: RangeTemplateRow,
      config: CyberRangeConfig,
      instanceName: string,
    ): () => InstanceSpec {
      const nodes = template.topology as RangeNode[];
      const primary = nodes[0];
      return () =>
        templateNodeToSpec(event.id, teamId, instanceName, primary, {
          ...config.quotas,
          ...((template.quotas as RangeQuota) ?? {}),
        });
    }

    /**
     * POST /api/events/:slug/range/templates — 템플릿 생성 (FR-C1).
     * 버전 1, 상태 draft로 시작한다 (게시는 PATCH status='published').
     */
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/range/templates',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const parsed = rangeTemplateBodySchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        let row: RangeTemplateRow;
        try {
          [row] = await db
            .insert(rangeTemplates)
            .values({
              eventId: event.id,
              slug: body.slug,
              name: body.name,
              description: body.description ?? null,
              version: 1,
              topology: body.topology,
              quotas: body.quotas,
              objectives: body.objectives,
              status: 'draft',
              createdBy: user.id,
            })
            .returning();
        } catch (err) {
          // range_templates_event_slug_uid (eventId, slug) 충돌
          if ((err as { code?: string }).code === '23505') {
            throw app.httpErrors.conflict(
              `Range template slug already exists for this event: ${body.slug}`,
            );
          }
          throw err;
        }

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'range.template.created',
          after: {
            templateId: row.id,
            slug: row.slug,
            version: row.version,
            nodeCount: (row.topology as RangeNode[]).length,
            objectiveCount: (row.objectives as RangeObjective[]).length,
          },
        });
        return reply.code(201).send(mapRangeTemplate(row));
      },
    );

    /**
     * GET /api/events/:slug/range/templates — 게시된 템플릿 목록 (FR-C1).
     * 이벤트 스코프 + 플랫폼 라이브러리(eventId null) 템플릿 모두 반환한다.
     */
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/range/templates',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404 (서브리지소트 공개 읽기 게이트)
        assertEventReadable(app, req.user, event);
        const rows = await db
          .select()
          .from(rangeTemplates)
          .where(
            and(
              eq(rangeTemplates.status, 'published'),
              sql`(${rangeTemplates.eventId} = ${event.id} OR ${rangeTemplates.eventId} IS NULL)`,
            ),
          )
          .orderBy(desc(rangeTemplates.createdAt));
        return { templates: rows.map(mapRangeTemplate) };
      },
    );

    /**
     * PATCH /api/range/templates/:id — 템플릿 업데이트 (버전++).
     * 권한: organizer/admin, 템플릿 이벤트 작성자, 또는 템플릿 생성자.
     * 버전 증가로 실행 중 환경의 스냅샷(spec_snapshot)은 그대로 유지된다
     * (FR-C1 버저닝 — reset_latest가 새 버전으로 재해결).
     */
    app.patch<{ Params: { id: string } }>(
      '/range/templates/:id',
      { preHandler: requireAuth(app) },
      async (req) => {
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const parsed = patchRangeTemplateSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        const [row] = await db
          .select()
          .from(rangeTemplates)
          .where(sql`${rangeTemplates.id}::text = ${req.params.id}`);
        if (!row) {
          throw app.httpErrors.notFound(`Range template not found: ${req.params.id}`);
        }
        // 권한: 전역 organizer/admin 또는 템플릿 이벤트 작성자 또는 생성자
        const isWriter = user.role === 'organizer' || user.role === 'admin';
        if (!isWriter) {
          if (row.createdBy === user.id) {
            // 생성자 권한 — 통과
          } else if (row.eventId) {
            const [event] = await db
              .select()
              .from(events)
              .where(eq(events.id, row.eventId));
            if (!event || event.createdBy !== user.id) {
              throw app.httpErrors.forbidden(
                'Requires organizer/admin, event creator, or template creator',
              );
            }
          } else {
            throw app.httpErrors.forbidden(
              'Requires organizer/admin or template creator',
            );
          }
        }

        const updates: Partial<RangeTemplateRow> & { version: number; updatedAt: Date } = {
          version: row.version + 1,
          updatedAt: new Date(),
        };
        if (body.name !== undefined) updates.name = body.name;
        if (body.description !== undefined) updates.description = body.description ?? null;
        if (body.topology !== undefined) updates.topology = body.topology;
        if (body.quotas !== undefined) updates.quotas = body.quotas;
        if (body.objectives !== undefined) updates.objectives = body.objectives;
        if (body.status !== undefined) updates.status = body.status;

        const [updated] = await db
          .update(rangeTemplates)
          .set(updates)
          .where(eq(rangeTemplates.id, row.id))
          .returning();

        await db.insert(auditLog).values({
          eventId: updated.eventId,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'range.template.updated',
          before: {
            templateId: row.id,
            version: row.version,
            status: row.status,
          },
          after: {
            templateId: updated.id,
            version: updated.version,
            status: updated.status,
          },
        });
        return mapRangeTemplate(updated);
      },
    );

    /**
     * POST /api/events/:slug/range/environments — 팀 환경 생성 (FR-C2).
     * 팀 멤버십 필요. 팀별 동시 환경 수 쿼터(FR-C3) 초과 시 409.
     * 인스턴스 지연 생성: instanceManager가 있으면 ensureInstance, 없으면
     * 행만 'pending'으로 생성한다 (첫 start 액션에서 프로비저닝).
     */
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/range/environments',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const parsed = createRangeEnvironmentSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        const userTeams = await findUserTeamsInEvent(db, user.id, event.id);
        if (userTeams.length === 0) {
          throw app.httpErrors.forbidden(
            'You must join a team in this event before creating range environments',
          );
        }
        const team = userTeams[0].team;

        // 템플릿 해석 (id 또는 slug, 이벤트 스코프 또는 플랫폼 라이브러리)
        const template = await findTemplate(event, body.templateId ?? body.templateSlug!);
        if (!template) {
          throw app.httpErrors.notFound(
            `Range template not found: ${body.templateId ?? body.templateSlug}`,
          );
        }

        // 쿼터 체크 (FR-C3): 팀의 라이브 레인지 환경 수 < maxConcurrentEnvironments
        const config = getCyberRangeConfig(event.config);
        const liveEnvs = await db
          .select({ id: instances.id })
          .from(instances)
          .where(
            and(
              eq(instances.eventId, event.id),
              eq(instances.teamId, team.id),
              eq(instances.kind, 'range' satisfies InstanceKind),
              sql`${instances.status} <> 'destroyed'`,
            ),
          );
        if (liveEnvs.length >= config.maxConcurrentEnvironments) {
          await db.insert(auditLog).values({
            eventId: event.id,
            actor: { type: 'user', id: user.id, name: user.displayName },
            action: 'range.environment.quota_exceeded',
            after: {
              teamId: team.id,
              liveEnvironments: liveEnvs.length,
              maxConcurrentEnvironments: config.maxConcurrentEnvironments,
            },
          });
          throw app.httpErrors.conflict(
            `Range environment quota exceeded (${liveEnvs.length}/${config.maxConcurrentEnvironments}) for team ${team.slug}`,
          );
        }

        const instanceName =
          body.name ?? `range:${template.slug}:v${template.version}`;
        const specFactory = specFactoryFor(event, team.id, template, config, instanceName);

        let row: typeof instances.$inferSelect;
        if (deps.instanceManager) {
          const managed = await deps.instanceManager.ensureInstance(
            event.id,
            team.id,
            'range',
            template.id,
            specFactory,
          );
          row = await db
            .select()
            .from(instances)
            .where(eq(instances.id, managed.id))
            .then((rows) => rows[0]!);
        } else {
          // 매니저 없음 — 행만 생성 (첫 start에서 프로비저닝, 지연 생성 계약)
          [row] = await db
            .insert(instances)
            .values({
              eventId: event.id,
              teamId: team.id,
              provider: deps.provider?.kind ?? 'local',
              kind: 'range',
              refId: template.id,
              status: 'pending',
            })
            .returning();
        }

        // 버전 고정 스냅샷 (FR-C1) — resolved 스펙을 instances에 영속.
        // InstanceSpec 필드를 최상위로 펼치고 래퍼 메타데이터를 함께 싣는다:
        // InstanceManager.recreate/reset이 캐시 없이 스냅샷만 보고도
        // 복원할 수 있어야 한다 (specFromSnapshot이 양쪽 형태를 정규화).
        const spec = specFactory();
        await writeSpecSnapshot(db, row.id, {
          ...spec,
          template: {
            id: template.id,
            slug: template.slug,
            version: template.version,
          },
          spec,
          nodes: template.topology,
          quotas: template.quotas,
          objectives: template.objectives,
        });

        const endpoint = await resolveEndpoint(deps, row.providerRef);
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'range.environment.created',
          after: {
            instanceId: row.id,
            teamId: team.id,
            templateId: template.id,
            templateVersion: template.version,
            status: row.status,
          },
        });
        const view = await buildEnvironmentView(db, deps, row, endpoint);
        return reply.code(201).send(view);
      },
    );

    /**
     * GET /api/events/:slug/range/environments — 이벤트의 레인지 환경 목록.
     * 공개 읽기 (팀 정보 포함). 상태별 카운트는 관리자 대시보드 위젯 입력.
     */
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/range/environments',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404
        assertEventReadable(app, req.user, event);
        const rows = await db
          .select({
            instance: instances,
            teamSlug: teams.slug,
            teamName: teams.name,
          })
          .from(instances)
          .innerJoin(teams, eq(instances.teamId, teams.id))
          .where(
            and(
              eq(instances.eventId, event.id),
              eq(instances.kind, 'range'),
              sql`${instances.status} <> 'destroyed'`,
            ),
          )
          .orderBy(desc(instances.createdAt));
        const environments = [];
        for (const r of rows) {
          const endpoint = await resolveEndpoint(deps, r.instance.providerRef);
          const view = await buildEnvironmentView(db, deps, r.instance, endpoint);
          environments.push({
            ...view,
            teamSlug: r.teamSlug,
            teamName: r.teamName,
          });
        }
        return { environments };
      },
    );

    /**
     * GET /api/range/environments/:id — 환경 상세 (상태 + 엔드포인트 + 목표
     * 진행 + 레인지 점수). 소유자(팀 멤버) 또는 organizer/admin/이벤트 작성자.
     */
    app.get<{ Params: { id: string } }>(
      '/range/environments/:id',
      { preHandler: requireAuth(app) },
      async (req) => {
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const [row] = await db
          .select()
          .from(instances)
          .where(sql`${instances.id}::text = ${req.params.id}`);
        if (!row || row.kind !== 'range') {
          throw app.httpErrors.notFound(`Range environment not found: ${req.params.id}`);
        }
        const [event] = await db
          .select()
          .from(events)
          .where(eq(events.id, row.eventId));
        if (!event) throw app.httpErrors.notFound('Event not found for environment');
        // M4 — draft 이벤트는 비라이터에게 404 (상세 조회 게이트)
        assertEventReadable(app, user, event);
        await assertCanManageEnvironment(db, app, user, event, row.teamId);

        const endpoint = await resolveEndpoint(deps, row.providerRef);
        return buildEnvironmentView(db, deps, row, endpoint);
      },
    );

    /**
     * POST /api/range/environments/:id/actions — 라이프사이클 액션 (FR-C2).
     *
     * - start: ensureInstance (지연 생성/깨우기) — 정지된 환경 재개.
     * - stop: DB 상태 'stopped' (프로바이더 정지는 InstanceManager/TTL 위임).
     * - reset: destroy + 동일 스펙 재생성 (점수 이력 보존).
     * - reset_latest: 현재 템플릿(최신 버전)에서 스펙 재해결 후 리셋.
     * - snapshot: 프로바이더 선택 메서드 snapshotInstance (docker: 커밋,
     *   local: 메타데이터). 미지원 시 메타데이터 전용 스냅샷.
     * - destroy: 프로바이더 폐기 + 행 'destroyed' (파괴적 — 감사 기록).
     * 모든 액션은 감사 로그를 남긴다 (FR-C2).
     */
    app.post<{ Params: { id: string } }>(
      '/range/environments/:id/actions',
      { preHandler: requireAuth(app) },
      async (req) => {
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const parsed = rangeActionSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const action = parsed.data.action;

        const [row] = await db
          .select()
          .from(instances)
          .where(sql`${instances.id}::text = ${req.params.id}`);
        if (!row || row.kind !== 'range') {
          throw app.httpErrors.notFound(`Range environment not found: ${req.params.id}`);
        }
        const [event] = await db
          .select()
          .from(events)
          .where(eq(events.id, row.eventId));
        if (!event) throw app.httpErrors.notFound('Event not found for environment');
        await assertCanManageEnvironment(db, app, user, event, row.teamId);

        const config = getCyberRangeConfig(event.config);
        const template = row.refId
          ? await db
              .select()
              .from(rangeTemplates)
              .where(eq(rangeTemplates.id, row.refId))
              .then((rows) => rows[0] ?? null)
          : null;
        const instanceName = `range:${template?.slug ?? row.id}:v${template?.version ?? 1}`;
        const specFactory = template
          ? specFactoryFor(event, row.teamId, template, config, instanceName)
          : undefined;

        let snapshotResult: RangeSnapshotResult | null = null;
        let updated = row;

        switch (action) {
          case 'start': {
            if (deps.instanceManager && specFactory) {
              const managed = await deps.instanceManager.ensureInstance(
                event.id,
                row.teamId,
                'range',
                row.refId ?? template?.id ?? null,
                specFactory,
              );
              const [r] = await db
                .select()
                .from(instances)
                .where(eq(instances.id, managed.id));
              if (r) updated = r;
            } else {
              [updated] = await db
                .update(instances)
                .set({ status: 'running', lastAccessedAt: new Date() })
                .where(eq(instances.id, row.id))
                .returning();
            }
            break;
          }
          case 'stop': {
            [updated] = await db
              .update(instances)
              .set({ status: 'stopped', lastAccessedAt: new Date() })
              .where(eq(instances.id, row.id))
              .returning();
            break;
          }
          case 'reset': {
            if (deps.instanceManager && specFactory) {
              await deps.instanceManager.resetInstance(row.id, specFactory);
              const [r] = await db
                .select()
                .from(instances)
                .where(eq(instances.id, row.id));
              if (r) updated = r;
            } else if (deps.provider && row.providerRef) {
              await deps.provider.destroyInstance(row.providerRef).catch(() => undefined);
              const handle = specFactory
                ? await deps.provider.createInstance(specFactory())
                : null;
              [updated] = await db
                .update(instances)
                .set({
                  status: handle?.status === 'error' ? 'error' : 'running',
                  providerRef: handle?.status === 'error' ? null : handle?.id ?? null,
                  lastAccessedAt: new Date(),
                  destroyedAt: null,
                })
                .where(eq(instances.id, row.id))
                .returning();
            } else {
              [updated] = await db
                .update(instances)
                .set({ status: 'pending', destroyedAt: null })
                .where(eq(instances.id, row.id))
                .returning();
            }
            break;
          }
          case 'reset_latest': {
            // 현재 템플릿(최신 버전)에서 스펙 재해결 — 버저닝 전략 (FR-C1)
            const latestTemplate = template
              ? await db
                  .select()
                  .from(rangeTemplates)
                  .where(eq(rangeTemplates.id, template.id))
                  .then((rows) => rows[0] ?? null)
              : null;
            const latestFactory = latestTemplate
              ? specFactoryFor(
                  event,
                  row.teamId,
                  latestTemplate,
                  config,
                  `range:${latestTemplate.slug}:v${latestTemplate.version}`,
                )
              : specFactory;
            if (deps.instanceManager && latestFactory) {
              await deps.instanceManager.resetInstance(row.id, latestFactory);
              const spec = latestFactory();
              await writeSpecSnapshot(db, row.id, {
                ...spec,
                template: latestTemplate
                  ? {
                      id: latestTemplate.id,
                      slug: latestTemplate.slug,
                      version: latestTemplate.version,
                    }
                  : null,
                spec,
                nodes: latestTemplate?.topology ?? [],
                quotas: latestTemplate?.quotas ?? config.quotas,
                objectives: latestTemplate?.objectives ?? [],
              });
              const [r] = await db
                .select()
                .from(instances)
                .where(eq(instances.id, row.id));
              if (r) updated = r;
            } else {
              [updated] = await db
                .update(instances)
                .set({ status: 'pending', lastAccessedAt: new Date() })
                .where(eq(instances.id, row.id))
                .returning();
            }
            break;
          }
          case 'snapshot': {
            // 프로바이더 선택 메서드 (프로퍼즈) — 미지원 시 메타데이터 전용
            if (deps.provider?.snapshotInstance && row.providerRef) {
              try {
                snapshotResult = await deps.provider.snapshotInstance(row.providerRef);
              } catch {
                snapshotResult = null;
              }
            }
            if (!snapshotResult) {
              snapshotResult = {
                ref: `snapshot:${row.id}:${Date.now()}`,
                metadata: {
                  instanceId: row.id,
                  templateId: row.refId,
                  spec: specFactory ? specFactory() : null,
                  capturedAt: new Date().toISOString(),
                },
              };
            }
            await writeSpecSnapshot(db, row.id, {
              ...( (row as { specSnapshot?: Record<string, unknown> }).specSnapshot ?? {}),
              lastSnapshot: snapshotResult,
            });
            break;
          }
          case 'destroy': {
            if (deps.provider && row.providerRef) {
              await deps.provider.destroyInstance(row.providerRef).catch(() => undefined);
            }
            [updated] = await db
              .update(instances)
              .set({ status: 'destroyed', destroyedAt: new Date() })
              .where(eq(instances.id, row.id))
              .returning();
            break;
          }
        }

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: `range.environment.${action}`,
          before: { instanceId: row.id, status: row.status },
          after: {
            instanceId: updated.id,
            status: updated.status,
            ...(snapshotResult ? { snapshotRef: snapshotResult.ref } : {}),
          },
        });

        const endpoint = await resolveEndpoint(deps, updated.providerRef);
        const view = await buildEnvironmentView(db, deps, updated, endpoint);
        return snapshotResult
          ? { action, environment: view, snapshot: snapshotResult }
          : { action, environment: view };
      },
    );
  };
}

/**
 * 등록 편의 래퍼 — 앱 팩토리(app.ts)에서 한 줄로 등록한다:
 * `registerRangesRoutes(app, { ...deps, instanceManager, provider })`.
 */
export function registerRangesRoutes(app: FastifyInstance, deps: RangesDeps): void {
  app.register(rangesRoutes(deps), { prefix: '/api' });
}