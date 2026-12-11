/**
 * Attack & Defense 서비스 API — 이벤트 스코프 서비스 CRUD + 공격 제출 (FR-A6~A9).
 *
 * 패턴은 challenges.ts/submissions.ts를 따른다: zod 검증 → 인증 가드(requireAuth)
 * → 이벤트 쓰기 권한(assertEventWriter) 또는 팀 소유권 → 감사 로그(auditLog).
 *
 * 공격 제출 채점 플로우 (submissions.ts submitFlag의 A&D 대응판):
 *  a. 이벤트 상태 게이트 (live/published 아니면 409)
 *  b. 팀 멤버십 확인 (403) + 팀당 레이트 리밋 (초과 429 + 감사, M-2)
 *  c. 공격 기본 배점 파생 (이벤트 설정 basePointsPerAttack, 요청 값 아님 — H-1)
 *     + 자사 서비스 플래그 정책 평가 (evaluateOwnServiceFlag, FR-A11)
 *     + 공격 증거 자동 검증 (이벤트 설정 attackEvidenceRegex, FR-A3)
 *  d. 멱등 사전 확인 — 같은 키 원장 이벤트 존재 시 기존 결과 반환 (200, 채점/발행 생략)
 *  e. computeAttackPointEvents 엔진 초안 (결정적 멱등성 키
 *     `ad_atk:{teamId}:{serviceId}:{clientKey}` — 대상 서비스 스코프, L-1)
 *     + 원장 subject에 payload 스냅샷 (증거 보존, FR-A12)
 *  f. 원장 append (멱등 — LedgerStore가 키 충돌 시 기존 행 반환)
 *  g. 리더보드 반영(applyScoringEvent) + 리더보드/피드 발행
 *  h. 감사 로그 (증거 원문 보존) + 응답 (201)
 *
 * 범위 결정 (2026-12-10, 창립자 ruling — 리뷰 Open Questions):
 * - Q1: M2 공격 채점 범위 = 자동 채점 + static/regex 증거 검증
 *   (attackEvidenceRegex) + 증거 영속(원장 subject 스냅샷 + 감사 로그).
 *   수동 승인 큐(FR-A12 분쟁 큐)는 M4+ 백로그로 기록된다.
 * - Q2: FR-A14 SLA 기반 방어 점수는 유보(백로그) — 현행은 FR-A2의
 *   초당 점수율 모델(틱당 rate×interval×weight)만 구현한다.
 *
 * 공격 제출은 submissions 테이블에 영속하지 않는다 — challengeId NOTNull FK가
 * 문제(Challenge) 기준이라 서비스 대상 공격과 맞지 않는다 (스키마 동결).
 * 채점의 진원지는 원장(scoring_events)이며, 멱등성은 클라이언트 멱등성 키를
 * 팀 ID와 조합한 키(`ad_atk:{teamId}:{clientKey}`)로 확보한다.
 *
 * 인스턴스 수명주기 (FR-A7): services 테이블에 bundle 컬럼이 없으므로 생성 시
 * 받은 CreateServiceRequest.bundle은 인스턴스 스펙 생성에만 사용되고,
 * 재시작 시에는 서비스 행의 필드(protocol/port/healthcheck)에서 스펙을
 * 재도출한다 (InstanceManager의 프로세스 내 스펙 캐시가 있으면 우선).
 * 인스턴스 정지는 명시적 destroy 대신 TTL 회수(reapIdle/TtlReclaimWorker)에
 * 위임된다 — DELETE는 서비스 행을 'stopped_by_user'로 소프트 삭제한다.
 *
 * [워커 와이어링 가이드 — index.ts 통합 시, 이 파일은 index.ts를 수정하지 않는다]
 *
 * A&D 이벤트별로 HealthCheckWorker(workers/healthcheck.ts)를 시작한다:
 *
 *   // 1) 프로바이더 + 매니저 생성 (프로덕션 부트스트랩)
 *   const provider = new DockerProvider();          // 또는 new LocalProvider()
 *   const instanceManager = new InstanceManager(provider, drizzleInstanceStore(db));
 *   // → buildApp deps와 교합해 주입: { ...deps, instanceManager }
 *   //   (servicesRoutes가 선택적 instanceManager 의존을 소비한다)
 *
 *   // 2) 이벤트별 워커 (onEventWentLive 훅에서도 동일하게 시작)
 *   const worker = new HealthCheckWorker({
 *     provider,
 *     // 엔진 기반 상태 판정 (engines/attackdefense.ts evaluateHealthCheck, 2-of-3)
 *     evaluateHealth: (history, result) =>
 *       evaluateHealthCheck({ type: 'http' }, result, history),
 *     // 멀티 노드 이력 공유 (Redis 해시 `hc:{instanceId}`)
 *     historyStore: new RedisHealthHistoryStore(redis),
 *   });
 *
 *   // 3) 이벤트 시작 (체크 주기는 이벤트 설정 AttackDefenseEventConfig)
 *   const adConfig = eventConfig.attackDefense;
 *   worker.start(event.id, {
 *     checkIntervalSec: adConfig?.checkIntervalSec ?? 30,
 *     // 결정적 전환(up/down)마다 틱 기반 방어 점수 채점:
 *     // 인스턴스 → 서비스 역참조는 instances.refId (ensureInstance가
 *     // service.id를 refId로 저장하므로 providerRef = 프로바이더 핸들 id)
 *     onScore: async (drafts) => {
 *       for (const draft of drafts) {
 *         const state = draft.subject.state as 'up' | 'down';
 *         const providerRef = String(draft.subject.instanceId);
 *         const [managed] = await db
 *           .select({ serviceId: instances.refId })
 *           .from(instances)
 *           .where(eq(instances.providerRef, providerRef));
 *         if (!managed?.serviceId) continue;
 *         const [service] = await db
 *           .select()
 *           .from(services)
 *           .where(eq(services.id, managed.serviceId));
 *         if (!service) continue;
 *         // 엔진의 틱 기반 방어 점수 (멱등 키 `ad_def:{serviceId}:{tickTs}` —
 *         // 같은 틱 창 중복 지급 차단). down + 페널티 미설정 → 빈 배열.
 *         const tickDrafts = computeDefenseTickEvents({
 *           eventId: event.id,
 *           teamId: service.teamId,
 *           service: {
 *             id: service.id,
 *             name: service.name,
 *             weights: service.weights as { attack: number; defense: number },
 *           },
 *           checkIntervalSec: adConfig?.checkIntervalSec ?? 30,
 *           defenseRatePerSec: adConfig?.defenseRatePerSec ?? 1,
 *           lastCheckOk: state === 'up',
 *           now: new Date(),
 *           downtimePenaltyPerMin: adConfig?.downtimePenaltyPerMin,
 *         });
 *         const persisted = await ledger.append(tickDrafts);
 *         for (const se of persisted) {
 *           await leaderboard.applyScoringEvent(event.id, {
 *             teamId: se.teamId,
 *             type: se.type,
 *             pointsDelta: se.pointsDelta,
 *             id: se.id,
 *           });
 *         }
 *       }
 *       // 발행은 콜백당 1회 배칭 (submissions.ts와 동일 패턴, NFR-1)
 *       const lb = await leaderboard.getLeaderboard(event.slug);
 *       await publisher.publishLeaderboard(event.slug, lb.entries);
 *     },
 *     // 선택: 상태 전이 시 서비스 행 갱신 (관측성) —
 *     // onStateChange에서 lastCheckAt/lastCheckOk와
 *     // status 매핑(up/down/flaky_* → running/unhealthy)을 수행할 수 있다.
 *   });
 *
 * 주의: 워커의 onScore는 결정적 **전이**에서만 방출된다 (중복 이벤트 방지).
 * 매 체크 틱마다 방어 점수를 누적하려면 onStateChange(모든 전이 알림) 또는
 * 별도 틱 루프에서 computeDefenseTickEvents를 호출하면 된다 — 엔진의 키가
 * 틱 경계(`ad_def:{serviceId}:{tickTs}`)로 정렬되어 같은 틱 창 중복을
 * 이미 차단한다.
 */
import { and, asc, desc, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
} from 'fastify';
import type {
  HealthCheckConfig,
  ScoringEvent,
  Service,
  ServiceBundle,
  ServiceProtocol,
  ServiceStatus,
} from '@flagstorm/shared';
import { deepMergeConfig } from '@flagstorm/shared';
import {
  auditLog,
  instances,
  scoringEvents,
  services,
  teams,
  type ServiceRow,
} from '../db/schema.js';
import type { AppDeps } from '../app.js';
import { mapScoringEvent, mapService } from './mappers.js';
import {
  assertEventReadable,
  badRequest,
  findEventBySlug,
  findUserTeamsInEvent,
  isSubmittableStatus,
  persistAndPublishScoringEvents,
  rateLimitHit,
} from './helpers.js';
import { requireAuth } from './auth.js';
import {
  computeAttackPointEvents,
  evaluateOwnServiceFlag,
  type OwnServiceFlagPolicy,
} from '../engines/attackdefense.js';
import { hasReDoSRisk } from '../engines/jeopardy.js';
import type { InstanceManager, InstanceSpec, ManagedInstance } from '../providers/index.js';

// ─────────────────────────────────────────────
// 의존성 확장 (app.ts 미수정 — 교차 타입으로 주입 지점 제공)
// ─────────────────────────────────────────────

/**
 * services 라우트가 소비하는 의존성 — AppDeps + 선택적 InstanceManager.
 * 통합 시: `{ ...deps, instanceManager: new InstanceManager(provider, drizzleInstanceStore(db)) }`.
 * instanceManager가 없으면 서비스 행만 관리한다 (인스턴스 지연 생성 생략).
 */
export type ServicesDeps = AppDeps & {
  instanceManager?: InstanceManager;
};

// ─────────────────────────────────────────────
// 정책 상수 (스키마 동결 — 이벤트 설정 필드 부재분의 기본값)
// ─────────────────────────────────────────────

/** FR-A11 자사 서비스 공격 기본 정책 — 부분 점수 허용 ('reject'보다 관대) */
const DEFAULT_OWN_SERVICE_FLAG_POLICY: OwnServiceFlagPolicy = 'half_points';

/** 공격 제출 기본 배점 — 이벤트 설정(basePointsPerAttack)로 오버라이드 가능 (H-1) */
const DEFAULT_ATTACK_BASE_POINTS = 100;

/** restartPolicy='limited'일 때 maxRestarts 미지정 기본값 */
const DEFAULT_MAX_RESTARTS = 3;

/**
 * 팀당 레이트 리밋 기본값 (보안 리뷰 M-2 — submissions.ts의 Redis 패턴 준용).
 * 이벤트 설정으로 오버라이드: config.attackDefense.rateLimits.{attacksPerMinPerTeam,
 * restartsPerMinPerTeam} (AttackDefenseEventConfig에 필드가 없으므로 캐스트 읽기).
 */
const DEFAULT_ATTACKS_PER_MIN_PER_TEAM = 60;
const DEFAULT_RESTARTS_PER_MIN_PER_TEAM = 10;

// ─────────────────────────────────────────────
// Zod 스키마 (challenges.ts 패턴 — 범위/열거형 강제)
// ─────────────────────────────────────────────

const healthcheckSchema = z.object({
  type: z.enum(['http', 'tcp']),
  /** http: 경로 (기본 /) */
  path: z.string().max(500).optional(),
  /** http: 기대 상태 코드 (기본 200-399) */
  expectStatus: z.number().int().min(100).max(599).optional(),
  /** http: 응답 본문에 포함될 문자열 (선택) */
  expectBody: z.string().max(500).optional(),
  /** tcp: 포트 (기본: 서비스 internalPort) */
  port: z.number().int().min(1).max(65535).optional(),
});

const weightsSchema = z.object({
  attack: z.number().positive().max(100).optional(),
  defense: z.number().positive().max(100).optional(),
});

/** bundle — challenges.ts의 bundleSchema와 동일 형태 (모듈 비공개라 로컬 정의) */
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
      healthcheck: healthcheckSchema.optional(),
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

const createServiceSchema = z.object({
  name: z.string().min(1).max(100),
  protocol: z.enum(['http', 'tcp', 'udp']),
  internalPort: z.number().int().min(1).max(65535),
  healthcheck: healthcheckSchema.optional(),
  weights: weightsSchema.optional(),
  bundle: bundleSchema.optional(),
});

const patchServiceSchema = z.object({
  weights: weightsSchema.optional(),
  // 부분 패치 — 모든 필드 선택 (기존 값과 deep-merge, challenges.ts config 패턴)
  healthcheck: healthcheckSchema.partial().optional(),
});

const attackSchema = z.object({
  /** 클라이언트 생성 멱등성 키 (재시도 안전) — 스코프 `ad_atk:{teamId}:{serviceId}:{key}` */
  idempotencyKey: z.string().min(1).max(200),
  /** 공격 근거/플래그 원문 (증거 — 원장 subject + 감사 로그에 보존, FR-A12) */
  payload: z.string().min(1).max(5000),
  // basePoints는 요청에서 제거 (보안 리뷰 H-1) — 이벤트 설정에서 파생한다:
  // config.attackDefense.basePointsPerAttack ?? DEFAULT_ATTACK_BASE_POINTS
});

// ─────────────────────────────────────────────
// 헬퍼
// ─────────────────────────────────────────────

/** 서비스 행 → 인스턴스 스펙 (FR-A7 지연 생성). bundle이 있으면 image/command 등 반영. */
function buildAdInstanceSpec(
  eventId: string,
  teamId: string,
  name: string,
  protocol: ServiceProtocol,
  internalPort: number,
  healthcheck: HealthCheckConfig,
  bundle?: ServiceBundle,
): InstanceSpec {
  return {
    eventId,
    teamId,
    kind: 'ad_service',
    name,
    image: bundle?.service?.image,
    command: bundle?.service?.command,
    ports: bundle?.service?.ports ?? [{ internal: internalPort, protocol }],
    healthcheck,
    resources: bundle?.service?.resources,
  };
}

/** 프로토콜별 기본 헬스체크 — http는 경로 '/', 그 외는 tcp 포트 점검 */
function defaultHealthcheck(
  protocol: ServiceProtocol,
  internalPort: number,
): HealthCheckConfig {
  return protocol === 'http'
    ? { type: 'http', path: '/' }
    : { type: 'tcp', port: internalPort };
}

// ─────────────────────────────────────────────
// 라우트 플러그인
// ─────────────────────────────────────────────

/**
 * A&D 서비스 라우트 — challenges.ts와 동일한 플러그인 팩토리 패턴.
 * 등록: `app.register(servicesRoutes(deps), { prefix: '/api' })`
 * (편의 래퍼: registerServicesRoutes).
 */
export function servicesRoutes(deps: ServicesDeps): FastifyPluginAsync {
  const { db } = deps;

  return async function servicesPlugin(app: FastifyInstance) {
    /**
     * 서비스 해석 — 이름 또는 uuid 모두 허용 (challenges.ts의 슬러그-or-uuid
     * 계약과 동일). uuid 비교는 id를 text로 캐스팅해 비-uuid 파라미터의
     * 22P02를 피한다.
     */
    async function findServiceByParam(
      eventId: string,
      param: string,
    ): Promise<ServiceRow | null> {
      const row = await db.query.services.findFirst({
        where: and(
          eq(services.eventId, eventId),
          or(
            eq(services.name, param),
            sql`${services.id}::text = ${param}`,
          ),
        ),
      });
      return row ?? null;
    }

    /** 팀의 현재 총점 (원장 폴드 — submissions.ts teamTotal과 동일) */
    async function teamTotal(
      eventId: string,
      teamId: string,
    ): Promise<number> {
      const [{ total }] = await db
        .select({
          total: sql<number>`COALESCE(SUM(points_delta), 0)::int`,
        })
        .from(scoringEvents)
        .where(
          and(
            eq(scoringEvents.eventId, eventId),
            eq(scoringEvents.teamId, teamId),
          ),
        );
      return total;
    }

    /** 쓰기 권한: 이벤트 작성자(organizer/admin/생성자) 또는 서비스 소유 팀 멤버 */
    async function assertCanManage(
      user: NonNullable<FastifyRequest['user']>,
      event: Awaited<ReturnType<typeof findEventBySlug>>,
      service: ServiceRow,
    ): Promise<void> {
      const isWriter =
        user.role === 'organizer' ||
        user.role === 'admin' ||
        event.createdBy === user.id;
      if (isWriter) return;
      const userTeams = await findUserTeamsInEvent(db, user.id, event.id);
      const isOwner = userTeams.some((ut) => ut.team.id === service.teamId);
      if (!isOwner) {
        throw app.httpErrors.forbidden(
          'Requires organizer/admin, event creator, or owning team membership',
        );
      }
    }

    /** POST /api/events/:slug/services — 서비스 생성 (FR-A6) */
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/services',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const parsed = createServiceSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        // 팀 멤버십 — 서비스는 팀 소유 (개별 경기 모드도 팀 단위로 관리)
        const userTeams = await findUserTeamsInEvent(db, user.id, event.id);
        if (userTeams.length === 0) {
          throw app.httpErrors.forbidden(
            'You must join a team in this event before creating services',
          );
        }
        const team = userTeams[0].team;

        const healthcheck: HealthCheckConfig =
          (body.healthcheck as HealthCheckConfig | undefined) ??
          defaultHealthcheck(body.protocol, body.internalPort);
        const weights = deepMergeConfig(
          { attack: 1, defense: 1 },
          body.weights,
        );

        let row: ServiceRow;
        try {
          [row] = await db
            .insert(services)
            .values({
              eventId: event.id,
              teamId: team.id,
              name: body.name,
              protocol: body.protocol,
              internalPort: body.internalPort,
              healthcheck,
              weights,
              status: 'stopped',
            })
            .returning();
        } catch (err) {
          // services_team_name_uid (teamId, name) 충돌
          if ((err as { code?: string }).code === '23505') {
            throw app.httpErrors.conflict(
              `Service name already exists for this team: ${body.name}`,
            );
          }
          throw err;
        }

        // 인스턴스 지연 생성 (FR-A7) — 주입된 InstanceManager가 있을 때만.
        // 실패는 서비스 생성을 실패시키지 않는다 ('stopped' 유지, 재시도 가능).
        let current = row;
        if (deps.instanceManager) {
          try {
            const managed = await deps.instanceManager.ensureInstance(
              event.id,
              team.id,
              'ad_service',
              row.id,
              () =>
                buildAdInstanceSpec(
                  event.id,
                  team.id,
                  body.name,
                  body.protocol,
                  body.internalPort,
                  healthcheck,
                  body.bundle as ServiceBundle | undefined,
                ),
            );
            if (managed.status !== 'error') {
              const [updated] = await db
                .update(services)
                .set({ status: 'running', publicHost: managed.endpoint ?? null })
                .where(eq(services.id, row.id))
                .returning();
              if (updated) current = updated;
            }
          } catch {
            // 인스턴스 프로비저닝 실패 — 서비스는 'stopped'로 남긴다
          }
        }

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'service.created',
          after: {
            serviceId: current.id,
            name: current.name,
            protocol: current.protocol,
            internalPort: current.internalPort,
            teamId: team.id,
          },
        });
        return reply.code(201).send(mapService(current));
      },
    );

    /** GET /api/events/:slug/services — 목록 (공개 읽기, 팀 정보 포함) */
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/services',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404 (서브리지소트 공개 읽기 게이트)
        assertEventReadable(app, req.user, event);
        const rows = await db
          .select({
            service: services,
            teamSlug: teams.slug,
            teamName: teams.name,
          })
          .from(services)
          .innerJoin(teams, eq(services.teamId, teams.id))
          .where(eq(services.eventId, event.id))
          .orderBy(asc(services.createdAt));
        return {
          services: rows.map((r) => ({
            ...mapService(r.service),
            teamSlug: r.teamSlug,
            teamName: r.teamName,
          })),
        };
      },
    );

    /** GET /api/events/:slug/services/:id — 상세 (이름 또는 uuid, 공개 읽기) */
    app.get<{ Params: { slug: string; id: string } }>(
      '/events/:slug/services/:id',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404
        assertEventReadable(app, req.user, event);
        const row = await findServiceByParam(event.id, req.params.id);
        if (!row) {
          throw app.httpErrors.notFound(`Service not found: ${req.params.id}`);
        }
        // FR-A7: 서비스 상세 접근 = 인스턴스 접근 — TTL 아이들 판정 갱신
        // (touchInstance: lastAccessedAt). 실패는 조회 응답을 실패시키지 않는다.
        if (deps.instanceManager) {
          try {
            const [inst] = await db
              .select({ id: instances.id })
              .from(instances)
              .where(
                and(
                  eq(instances.refId, row.id),
                  sql`${instances.status} <> 'destroyed'`,
                ),
              )
              .orderBy(desc(instances.createdAt));
            if (inst) await deps.instanceManager.touchInstance(inst.id);
          } catch {
            // 터치 실패는 조회에 영향 없음 (best-effort)
          }
        }
        const [withTeam] = await db
          .select({
            service: services,
            teamSlug: teams.slug,
            teamName: teams.name,
          })
          .from(services)
          .innerJoin(teams, eq(services.teamId, teams.id))
          .where(eq(services.id, row.id));
        return {
          ...mapService(withTeam.service),
          teamSlug: withTeam.teamSlug,
          teamName: withTeam.teamName,
        };
      },
    );

    /** PATCH /api/events/:slug/services/:id — weights/healthcheck 갱신 (deep-merge) */
    app.patch<{ Params: { slug: string; id: string } }>(
      '/events/:slug/services/:id',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const row = await findServiceByParam(event.id, req.params.id);
        if (!row) {
          throw app.httpErrors.notFound(`Service not found: ${req.params.id}`);
        }
        await assertCanManage(user, event, row);
        const parsed = patchServiceSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        const updates: Partial<typeof services.$inferInsert> = {};
        // 중첩 부분 패치 — 기존 값에 deep-merge (challenges.ts config 패턴)
        if (body.weights !== undefined) {
          updates.weights = deepMergeConfig(
            row.weights as Service['weights'],
            body.weights,
          );
        }
        if (body.healthcheck !== undefined) {
          updates.healthcheck = deepMergeConfig(
            row.healthcheck as HealthCheckConfig,
            body.healthcheck as HealthCheckConfig,
          );
        }
        // 빈 패치(no-op) — 변경 컬럼이 없으면 UPDATE를 실행하지 않는다
        if (Object.keys(updates).length === 0) {
          return mapService(row);
        }
        const [updated] = await db
          .update(services)
          .set(updates)
          .where(eq(services.id, row.id))
          .returning();
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'service.updated',
          before: {
            serviceId: row.id,
            weights: row.weights,
            healthcheck: row.healthcheck,
          },
          after: {
            serviceId: updated.id,
            weights: updated.weights,
            healthcheck: updated.healthcheck,
          },
        });
        return mapService(updated);
      },
    );

    /**
     * POST /api/events/:slug/services/:id/restart — 인스턴스 재시작 (FR-A7).
     *
     * 이벤트 설정 restartPolicy (AttackDefenseEventConfig):
     * - 'unlimited' (기본): 횟수 제한 없음.
     * - 'limited': restartCount < maxRestarts (미지정 시 기본 3) — 초과 409.
     * - 'auto': 자동 재시작 정책 — 수동 재시작은 서비스가 실행 중이 아닐 때만
     *   허용 ('running'이면 409, 자동 재시작이 담당).
     * 모든 정책에서 restartCount는 1 증가한다.
     */
    app.post<{ Params: { slug: string; id: string } }>(
      '/events/:slug/services/:id/restart',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const row = await findServiceByParam(event.id, req.params.id);
        if (!row) {
          throw app.httpErrors.notFound(`Service not found: ${req.params.id}`);
        }
        await assertCanManage(user, event, row);

        const adConfig = (event.config as {
          attackDefense?: {
            restartPolicy?: 'unlimited' | 'limited' | 'auto';
            maxRestarts?: number;
            rateLimits?: { restartsPerMinPerTeam?: number };
          };
        }).attackDefense;

        // 팀당 재시작 레이트 리밋 (M-2) — 재시작 스팸(방어 점수 그라인딩,
        // H-2 시나리오) 완화. 서비스 소유 팀 기준, 초과 시 429 + 감사 기록
        // (H2 공통 헬퍼 rateLimitHit).
        const rlKey = `rl:${event.id}:${row.teamId}:restarts`;
        const rlLimit =
          adConfig?.rateLimits?.restartsPerMinPerTeam ??
          DEFAULT_RESTARTS_PER_MIN_PER_TEAM;
        const rl = await rateLimitHit(deps.redis, rlKey, rlLimit);
        if (!rl.allowed) {
          await db.insert(auditLog).values({
            eventId: event.id,
            actor: { type: 'user', id: user.id, name: user.displayName },
            action: 'service.rate_limited',
            after: {
              teamId: row.teamId,
              serviceId: row.id,
              count: rl.count,
              limit: rlLimit,
            },
          });
          reply.header('Retry-After', String(rl.retryAfterSec));
          throw app.httpErrors.tooManyRequests('Restart rate limit exceeded');
        }

        const policy = adConfig?.restartPolicy ?? 'unlimited';
        if (policy === 'limited') {
          const max = adConfig?.maxRestarts ?? DEFAULT_MAX_RESTARTS;
          if (row.restartCount >= max) {
            throw app.httpErrors.conflict(
              `Restart limit reached (${row.restartCount}/${max}) for service ${row.name}`,
            );
          }
        }
        if (policy === 'auto' && row.status === 'running') {
          throw app.httpErrors.conflict(
            `Service ${row.name} is already running (auto restart policy)`,
          );
        }

        // 인스턴스 재시작 — 주입된 InstanceManager가 있을 때만 (없으면 상태만 갱신)
        let nextStatus: ServiceStatus = 'running';
        let managed: ManagedInstance | null = null;
        if (deps.instanceManager) {
          const specFactory = () =>
            buildAdInstanceSpec(
              event.id,
              row.teamId,
              row.name,
              row.protocol,
              row.internalPort,
              row.healthcheck as HealthCheckConfig,
            );
          try {
            const [instance] = await db
              .select()
              .from(instances)
              .where(
                and(
                  eq(instances.refId, row.id),
                  sql`${instances.status} <> 'destroyed'`,
                ),
              )
              .orderBy(desc(instances.createdAt));
            if (instance) {
              // 명시적 리셋: 폐기 + 동일 스펙으로 재생성 (점수 이력 보존)
              const reset = await deps.instanceManager.resetInstance(
                instance.id,
                specFactory,
              );
              managed = reset.after;
            } else {
              managed = await deps.instanceManager.ensureInstance(
                event.id,
                row.teamId,
                'ad_service',
                row.id,
                specFactory,
              );
            }
          } catch {
            // 재시작 실패 — 서비스는 'stopped'로 표시 (재시도 가능)
            nextStatus = 'stopped';
          }
        }

        const [updated] = await db
          .update(services)
          .set({
            status: nextStatus,
            restartCount: row.restartCount + 1,
            // 형제 경로 패리티 (보안 리뷰): 동적 호스트 포트는 재시작마다
            // 재할당된다 — managed 결과의 새 엔드포인트를 publicHost에
            // 반영한다 (생성 경로는 이미 동일 패턴). 에러 상태에서는
            // 기존 값을 보존한다.
            ...(managed && managed.status !== 'error'
              ? { publicHost: managed.endpoint ?? null }
              : {}),
          })
          .where(eq(services.id, row.id))
          .returning();
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'service.restarted',
          before: {
            serviceId: row.id,
            status: row.status,
            restartCount: row.restartCount,
          },
          after: {
            serviceId: updated.id,
            status: updated.status,
            restartCount: updated.restartCount,
            policy,
          },
        });
        return mapService(updated);
      },
    );

    /**
     * DELETE /api/events/:slug/services/:id — 소프트 삭제 (FR-A6).
     * 서비스 행을 'stopped_by_user'로 표시한다. 인스턴스 정지는 TTL 회수
     * (reapIdle: 아이들 정지 → destroyHr 초과 시 폐기)에 위임된다.
     */
    app.delete<{ Params: { slug: string; id: string } }>(
      '/events/:slug/services/:id',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const row = await findServiceByParam(event.id, req.params.id);
        if (!row) {
          throw app.httpErrors.notFound(`Service not found: ${req.params.id}`);
        }
        await assertCanManage(user, event, row);
        await db
          .update(services)
          .set({ status: 'stopped_by_user' })
          .where(eq(services.id, row.id));
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'service.deleted',
          before: { serviceId: row.id, status: row.status },
          after: { serviceId: row.id, status: 'stopped_by_user' },
        });
        return reply.code(204).send();
      },
    );

    /**
     * POST /api/events/:slug/services/:id/attacks — 공격 제출 (FR-A3/A4/A11).
     *
     * 채점: computeAttackPointEvents → 원장 append → 리더보드 반영/발행.
     * 멱등성: 클라이언트 키를 팀 스코프로 결합 (`ad_atk:{teamId}:{clientKey}`)
     * — 같은 키 재전송은 사전 확인으로 기존 결과를 200 반환 (중복 지급/중복
     * 발행 없음). 신규 채점은 201.
     * 자사 서비스 공격: evaluateOwnServiceFlag 정책 (기본 'half_points' —
     * 부분 점수). 이벤트 상태 게이트: live/published에서만 허용 (409).
     */
    app.post<{ Params: { slug: string; id: string } }>(
      '/events/:slug/services/:id/attacks',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();

        // a. 이벤트 상태 게이트
        if (!isSubmittableStatus(event.status)) {
          throw app.httpErrors.conflict(
            `Attacks are accepted only when the event is live or published (current: ${event.status})`,
          );
        }
        const row = await findServiceByParam(event.id, req.params.id);
        if (!row) {
          throw app.httpErrors.notFound(`Service not found: ${req.params.id}`);
        }
        const parsed = attackSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        // b. 팀 멤버십 (공격 팀 = 요청자의 첫 팀, submissions.ts와 동일 규칙)
        const userTeams = await findUserTeamsInEvent(db, user.id, event.id);
        if (userTeams.length === 0) {
          throw app.httpErrors.forbidden(
            'You must join a team in this event before submitting attacks',
          );
        }
        const team = userTeams[0].team;

        // 이벤트 설정 (가중치/기본 배점/증거 검증/레이트 리밋 — H-1/M-2)
        const adConfig = (event.config as {
          attackDefense?: {
            attackWeight?: number;
            basePointsPerAttack?: number;
            attackEvidenceRegex?: string;
            ownServiceFlagPolicy?: 'reject' | 'half_points';
            rateLimits?: { attacksPerMinPerTeam?: number };
          };
        }).attackDefense;

        // b2. 팀당 레이트 리밋 (M-2 — H2 공통 헬퍼 rateLimitHit:
        //     INCR + EXPIRE 60s, 초과 시 429 + Retry-After + 감사)
        const rlKey = `rl:${event.id}:${team.id}:attacks`;
        const rlLimit =
          adConfig?.rateLimits?.attacksPerMinPerTeam ??
          DEFAULT_ATTACKS_PER_MIN_PER_TEAM;
        const rl = await rateLimitHit(deps.redis, rlKey, rlLimit);
        if (!rl.allowed) {
          await db.insert(auditLog).values({
            eventId: event.id,
            actor: { type: 'user', id: user.id, name: user.displayName },
            action: 'attack.rate_limited',
            after: {
              teamId: team.id,
              serviceId: row.id,
              count: rl.count,
              limit: rlLimit,
            },
          });
          reply.header('Retry-After', String(rl.retryAfterSec));
          throw app.httpErrors.tooManyRequests('Attack rate limit exceeded');
        }

        // c. 공격 기본 배점 — 이벤트 설정에서 파생 (요청 값 아님, H-1).
        //    자사 서비스 공격은 FR-A11 정책으로 조정 — 이벤트 설정
        //    ownServiceFlagPolicy (미지정 시 기본 'half_points', A11).
        let basePoints =
          adConfig?.basePointsPerAttack !== undefined &&
          adConfig.basePointsPerAttack > 0
            ? adConfig.basePointsPerAttack
            : DEFAULT_ATTACK_BASE_POINTS;
        if (row.teamId === team.id) {
          const ownPolicy: OwnServiceFlagPolicy =
            adConfig?.ownServiceFlagPolicy ?? DEFAULT_OWN_SERVICE_FLAG_POLICY;
          const own = evaluateOwnServiceFlag(ownPolicy, basePoints);
          if (!own.allowed) {
            throw app.httpErrors.forbidden(
              'Attacking your own service is not allowed by policy',
            );
          }
          basePoints = own.points;
        }

        // c2. 공격 증거 자동 검증 (FR-A3) — 이벤트 설정 정규식이 있으면
        //     payload가 일치해야 채점된다. 미설정이면 검증 없이 통과 (기본).
        //     보안 리뷰 M-2(fail-open 수정): 잘못된 정규식은 검증 생략(통과)이
        //     아니라 제출 거부(fail-closed)한다 — 설정 오류가 조용한 검증
        //     우회로 이어지면 안 된다. 감사 로그로 관리자가 인지 가능하게 한다.
        //     (설정 시점 400 검증은 events.ts eventConfigSchema의 refine이 담당)
        if (adConfig?.attackEvidenceRegex) {
          let evidenceRe: RegExp;
          try {
            evidenceRe = new RegExp(adConfig.attackEvidenceRegex);
          } catch {
            await db.insert(auditLog).values({
              eventId: event.id,
              actor: { type: 'user', id: user.id, name: user.displayName },
              action: 'attack.evidence_regex_invalid',
              after: {
                serviceId: row.id,
                teamId: team.id,
                attackEvidenceRegex: adConfig.attackEvidenceRegex,
              },
            });
            throw app.httpErrors.unprocessableEntity(
              'Attack evidence validation failed: event attackEvidenceRegex is not a valid regular expression',
            );
          }
          // security M-2 — 실행 시점 ReDoS fail-closed: 설정 시점 refine
          // (events.ts) 이전의 레거시 설정이라도 catastrophic backtracking
          // 위험 패턴은 synchronous test가 이벤트 루프를 블로킹할 수 있다.
          // 판정 휴리스틱은 엔진(engines/jeopardy.ts)과 단일 진실.
          if (hasReDoSRisk(adConfig.attackEvidenceRegex)) {
            await db.insert(auditLog).values({
              eventId: event.id,
              actor: { type: 'user', id: user.id, name: user.displayName },
              action: 'attack.evidence_regex_redos',
              after: {
                serviceId: row.id,
                teamId: team.id,
                attackEvidenceRegex: adConfig.attackEvidenceRegex,
              },
            });
            throw app.httpErrors.unprocessableEntity(
              'Attack evidence validation failed: event attackEvidenceRegex has catastrophic backtracking risk (e.g. nested quantifiers like (a+)+)',
            );
          }
          if (!evidenceRe.test(body.payload)) {
            throw app.httpErrors.unprocessableEntity(
              'Attack evidence does not match the event validation rule',
            );
          }
        }

        // d. 멱등 사전 확인 — 같은 키의 원장 이벤트가 있으면 신규 채점/발행
        //    없이 기존 결과 반환 (submitFlag의 멱등 INSERT 경로와 동일 세만틱).
        //    동시 재전송 경합은 원장 UNIQUE 키 + applyScoringEvent 멱등성이 흡수.
        //    키는 대상 서비스를 스코프한다 (L-1) — 같은 클라이언트 키가 다른
        //    서비스를 겨냥하면 신규 채점으로 처리된다.
        const ledgerKey = `ad_atk:${team.id}:${row.id}:${body.idempotencyKey}`;
        const [existing] = await db
          .select()
          .from(scoringEvents)
          .where(eq(scoringEvents.idempotencyKey, ledgerKey));
        if (existing) {
          const subject = existing.subject as Record<string, unknown>;
          return reply.code(200).send({
            scoringEvents: [mapScoringEvent(existing)],
            attack: {
              targetServiceId: row.id,
              targetServiceName: row.name,
              targetTeamId: row.teamId,
              basePoints: Number(subject.basePoints ?? basePoints),
              weight: Number(subject.weight ?? 1),
              pointsAwarded: existing.pointsDelta,
            },
            teamScoreAfter: await teamTotal(event.id, team.id),
          });
        }

        // e. 엔진 초안 (결정적 멱등성 키 `ad_atk:{teamId}:{serviceId}:{clientKey}`)
        const weight = adConfig?.attackWeight ?? 1;
        const drafts = computeAttackPointEvents({
          eventId: event.id,
          teamId: team.id,
          attack: {
            submissionId: `${team.id}:${row.id}:${body.idempotencyKey}`,
            targetServiceId: row.id,
            targetTeamId: row.teamId,
          },
          weight,
          basePoints,
        }).map((d) => ({
          // FR-A12: 공격 증거(원문) 보존 — 원장 subject에 payload 스냅샷
          // (분쟁 시 재현 가능, 스키마 동결 제약 우회 — 엔진은 순수 유지)
          ...d,
          subject: { ...d.subject, payload: body.payload },
        }));

        // f+g. 원장 append (멱등 — 충돌 시 기존 행 반환) + 리더보드 반영/발행
        //      (H1 공통 헬퍼 — 배칭 1회, NFR-1)
        const persisted = await persistAndPublishScoringEvents(
          deps,
          event.id,
          event.slug,
          drafts,
        );

        // 피드 발행 (공격 — 리더보드는 위 헬퍼에서 배칭 발행됨)
        const pointsAwarded = persisted
          .filter((se) => se.type === 'AD_ATTACK_POINT' && se.pointsDelta > 0)
          .reduce((sum, se) => sum + se.pointsDelta, 0);
        await deps.publisher.publishFeedItem(event.slug, {
          at: new Date().toISOString(),
          kind: 'attack',
          text: `${team.slug} attacked ${row.name} (+${pointsAwarded})`,
          teamSlug: team.slug,
          points: pointsAwarded,
        });

        // h. 감사 로그
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'service.attack_submitted',
          before: { serviceId: row.id },
          after: {
            serviceId: row.id,
            teamId: team.id,
            idempotencyKey: body.idempotencyKey,
            basePoints,
            weight,
            pointsAwarded,
            // FR-A12: 공격 증거 보존 — 분쟁 큐(검토 시) 재현용 원문 스냅샷
            payload: body.payload,
          },
        });

        // i. 응답
        return reply.code(201).send({
          scoringEvents: persisted as ScoringEvent[],
          attack: {
            targetServiceId: row.id,
            targetServiceName: row.name,
            targetTeamId: row.teamId,
            basePoints,
            weight,
            pointsAwarded,
          },
          teamScoreAfter: await teamTotal(event.id, team.id),
        });
      },
    );
  };
}

/**
 * 등록 편의 래퍼 — 앱 팩토리(app.ts)에서 한 줄로 등록한다:
 * `registerServicesRoutes(app, { ...deps, instanceManager })`.
 * challenges.ts 패턴(`app.register(challengeRoutes(deps, options), { prefix: '/api' })`)과
 * 동일한 prefix('/api') 아래 라우트를 등록한다.
 */
export function registerServicesRoutes(
  app: FastifyInstance,
  deps: ServicesDeps,
): void {
  app.register(servicesRoutes(deps), { prefix: '/api' });
}