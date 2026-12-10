/**
 * FlagStorm 서버 부트스트랩 — 설정 로드, 인프라 연결, 앱 조립, 우아한 종료.
 *
 * Stream B/C 모듈 어댑터:
 * - ledger: LedgerStore.append는 DB 행(ScoringEventRow[])을 반환하므로
 *   공유 엔티티(ScoringEvent)로 맵핑하는 얇은 어댑터를 통과시킨다.
 * - jeopardy: engines/jeopardy.ts의 순수 함수(validateFlag/computeSolveEvents)를
 *   JeopardyEngineLike 객체 인터페이스로 감싼다.
 * - rules: evaluateRules(rules, trigger)는 RulesEvaluator 계약에 그대로 대입된다.
 *
 * 리더보드 내구성 (ADR-004): 부트스트랩 시 live/scoring 이벤트에 대해
 * restoreFromLedger 1회 + startSnapshotScheduler(60s) 와이어링. 이벤트가
 * 사후에 live로 전이되면 deps.onEventWentLive 훅이 동일 로직을 수행한다.
 *
 * 모드 워커 (M2/M3/M4/M5): 같은 훅에서 이벤트 모드에 따라 1회씩 시작한다 —
 * A&D: HealthCheckWorker(체크 주기 = 이벤트 설정) scoreEveryTick으로 매
 * 체크 틱 방어 점수를 채점한다 (엔진 틱 정렬 키 dedup; 원장→리더보드→발행
 * 배칭 1회). onStateChange로 services.lastCheckOk/status를 갱신한다
 * (M3 service_healthy 캡처 소비). onRuleTrigger로 결정적 헬스 전환을 규칙
 * 엔진에 배선한다 (M4 T7 — service_check_ok/fail). KoTH: 60초 에폭 정렬
 * setInterval로 홀딩 점수 누적 + 캡처 토큰 만료 평가 + AFK 자동 해제
 * (accrue 내부에서 파이프라인 처리). Hybrid: PhaseSchedulerWorker가 페이즈
 * 만기 자동 전이를 스윕한다 (M4 T5 — performPhaseTransition 위임, 멱등).
 * Cyber range: 60초 에폭 정렬 틱으로 실행 중 환경의 업타임 보너스를
 * accrual한다 (M5 — computeUptimeBonusEvents). 이벤트 종료(finished/
 * archived) 후엔 크레딧이 중단되고 KoTH/레인지 틱 워커가 정지한다
 * (드립트 방지). 인스턴스 아이들 TTL 회수는 TtlReclaimWorker가 전역 1개로
 * 스윕한다 (FR-A7).
 */
import { Redis } from 'ioredis';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type {
  EventConfig,
  ScoringEvent,
  SubmitFlagRequest,
} from '@flagstorm/shared';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import {
  buildApp,
  type AppDeps,
  type AppOptions,
  type JeopardyEngineLike,
  type LedgerStoreLike,
} from './app.js';
import { auditLog, challenges, events, instances, services, users } from './db/schema.js';
import { mapScoringEvent } from './api/mappers.js';
import {
  findUserTeamsInEvent,
  isScoringActiveStatus,
} from './api/helpers.js';
import { submitFlag } from './api/submissions.js';
import { accrueKothTick, autoReleaseKothHills } from './api/hills.js';
import { Counter } from 'prom-client';
import { metricsRegistry } from './api/metrics.js';
import { LedgerStore } from './ledger/store.js';
import {
  computeSolveEvents,
  normalizeFlag,
  validateFlag,
} from './engines/jeopardy.js';
import { evaluateRules } from './engines/rules.js';
import {
  computeDefenseTickEvents,
  evaluateHealthCheck,
  normalizeServiceCount,
} from './engines/attackdefense.js';
import {
  DockerProvider,
  InstanceManager,
  drizzleInstanceStore,
} from './providers/index.js';
import {
  HealthCheckWorker,
  RedisHealthHistoryStore,
  TtlReclaimWorker,
  createHealthRuleTriggerHandler,
} from './workers/index.js';
import { PhaseSchedulerWorker } from './workers/phase-scheduler.js';
import { performPhaseTransition } from './api/phases.js';
import {
  computeUptimeBonusEvents,
  getCyberRangeConfig,
} from './engines/cyberRange.js';
import {
  createLeaderboardService,
  startSnapshotScheduler,
  type SnapshotScheduler,
} from './realtime/leaderboard.js';
import { createRedisPublisher } from './realtime/redis-publisher.js';
import {
  registerWs,
  type WsAuthContext,
  type WsSubmitResult,
} from './realtime/ws.js';

export type WsSubmitHandler = (
  eventSlug: string,
  challengeSlug: string,
  submission: SubmitFlagRequest,
  auth: WsAuthContext,
) => Promise<WsSubmitResult>;

/**
 * 관측성 H-1: 워커 오류 카운터 (worker 라벨) — /metrics의 metricsRegistry에
 * 등록된다 (api/metrics.ts의 registerMetrics가 노출). 워커 onError 콜백에서
 * 증가시킨다: healthcheck / ttl-reclaim / phase-scheduler.
 */
export const workerErrorsTotal = new Counter({
  name: 'flagstorm_worker_errors_total',
  help: 'Worker error reports by worker name',
  labelNames: ['worker'],
  registers: [metricsRegistry],
});

/**
 * WS submit 처리기 — HTTP 라우트와 동일한 채점 코어(submitFlag)를 공유한다.
 *
 * 팀 신원 해석 (CRITICAL fix): 세션 토큰에 teamId 클레임이 없으므로 REST 경로와
 * 동일하게 멤버십 기반으로 해석한다 — 클라이언트 제어 메타(meta.teamId)를
 * 신원으로 사용하지 않는다. auth.teamId 클레임이 멤버십 목록에 있으면 우선.
 *
 * 문제 해석은 슬러그 또는 uuid (REST와 동일 계약).
 * ack 페이로드는 WsAckMessage 계약대로 Submission 엔티티(result.submission).
 */
export function createWsSubmitHandler(
  deps: AppDeps,
  options: AppOptions,
  /**
   * 관측성 M-1: 제출 실패 상세를 서버 로그로 보내는 콜백 (미지정 시 삼켜짐).
   * 클라이언트에는 일반 메시지를 반환하고 내부 오류 텍스트(DB/SQL 등)는
   * 이 콜백으로만 전달된다.
   */
  onError?: (
    err: unknown,
    context: { eventSlug: string; challengeSlug: string },
  ) => void,
): WsSubmitHandler {
  const { db } = deps;
  return async (eventSlug, challengeSlug, submission, auth) => {
    try {
      const event = await db.query.events.findFirst({
        where: eq(events.slug, eventSlug),
      });
      if (!event) {
        return {
          ok: false,
          error: { code: 'not_found', message: `Event not found: ${eventSlug}` },
        };
      }
      const challenge = await db.query.challenges.findFirst({
        where: and(
          eq(challenges.eventId, event.id),
          or(
            eq(challenges.slug, challengeSlug),
            sql`${challenges.id}::text = ${challengeSlug}`,
          ),
        ),
      });
      if (!challenge) {
        return {
          ok: false,
          error: {
            code: 'not_found',
            message: `Challenge not found: ${challengeSlug}`,
          },
        };
      }
      const userTeams = await findUserTeamsInEvent(db, auth.userId, event.id);
      if (userTeams.length === 0) {
        return {
          ok: false,
          error: {
            code: 'forbidden',
            message:
              'User has no team in this event — join or create a team first',
          },
        };
      }
      const team =
        userTeams.find((t) => t.team.id === auth.teamId)?.team ??
        userTeams[0].team;

      const result = await submitFlag(deps, options, {
        event,
        challenge,
        team: { id: team.id, slug: team.slug },
        idempotencyKey: submission.idempotencyKey,
        payload: submission.payload,
        kind: submission.kind,
        meta: submission.meta,
        // FR-J6 공개 게이트 면제 판정 — submitFlag 코어의 게이트가 비라이터의
        // 미해제 문제 제출을 409로 차단한다 (보안 리뷰 지적 #1, WS 채널 패리티).
        // 라이터 = organizer/admin 또는 이벤트 생성자 (helpers.isEventWriter와
        // 동일 술어). auth.role은 보안 M-3에 의해 DB 사용자 행에서 재확인된다.
        isWriter:
          auth.role === 'organizer' ||
          auth.role === 'admin' ||
          event.createdBy === auth.userId,
      });
      // WsAckMessage 계약: submission?: Submission
      return { ok: true, submission: result.submission };
    } catch (err) {
      // 관측성 M-1: 내부 오류(raw message — DB/SQL 텍스트 등)는 참가자에게
      // 노출하지 않는다. 상세는 서버 로그(onError)로, 클라이언트에는 일반
      // 메시지를 반환한다.
      onError?.(err, { eventSlug, challengeSlug });
      return {
        ok: false,
        error: {
          code: 'submission_failed',
          message: 'Submission failed — please retry',
        },
      };
    }
  };
}

/**
 * M5 — 사이버 레인지 업타임 보너스 accrual (FR-C2 / engines/cyberRange.ts
 * computeUptimeBonusEvents).
 *
 * 정산 창: **직전 완료된** 에폭 1시간 창 — 매 틱마다 현재 실행 중인
 * (status='running', kind='range') 레인지 인스턴스의 팀에 대해 이전 1시간을
 * 크레딧한다. v1 근사: 실행 중 = 창 전체 헬시 (헬스 프로브 기반 정밀 집기는
 * 백로그 — 문서화된 결정). 엔진 멱등 키 `range-up:{teamId}:{windowStartIso}`
 * 가 팀당 시간당 exactly-once를 보장한다 (같은 창의 재틱/재시도는 원장 dedup).
 *
 * delta = floor(uptimeBonusPerHour × 60분 / 60) = 시간당 보너스 점수/팀.
 * 게이트: 이벤트 상태(isScoringActiveStatus — 종료 후 드립트 방지) +
 * cyberRange.scoring.enabled && uptimeBonusPerHour > 0.
 */
export async function accrueRangeUptimeBonus(
  deps: Pick<AppDeps, 'db' | 'ledger' | 'publisher' | 'leaderboard'>,
  eventId: string,
  now: Date = new Date(),
): Promise<ScoringEvent[]> {
  const { db, ledger, leaderboard, publisher } = deps;
  const event = await db.query.events.findFirst({
    where: eq(events.id, eventId),
  });
  if (!event) return [];
  // 이벤트 종료 후 드립트 방지 — 종료 상태에서 크레딧 중단
  if (!isScoringActiveStatus(event.status)) return [];
  const rangeConfig = getCyberRangeConfig(event.config);
  if (
    !rangeConfig.scoring.enabled ||
    rangeConfig.scoring.uptimeBonusPerHour <= 0
  ) {
    return [];
  }
  // 실행 중 레인지 인스턴스의 팀 (중복 제거 — 팀당 창 1크레딧, 엔진 키 dedup)
  const rows = await db
    .select({ teamId: instances.teamId })
    .from(instances)
    .where(
      and(
        eq(instances.eventId, eventId),
        eq(instances.kind, 'range'),
        eq(instances.status, 'running'),
      ),
    );
  const teamIds = [...new Set(rows.map((r) => r.teamId))];
  if (teamIds.length === 0) return [];
  // 직전 완료 에폭 1시간 창의 windowStart — 같은 시간 내 결정적 (멱등)
  const hourMs = 3_600_000;
  const windowStart = new Date(
    Math.floor(now.getTime() / hourMs) * hourMs - hourMs,
  );
  const drafts = teamIds.flatMap((teamId) =>
    computeUptimeBonusEvents({
      eventId,
      teamId,
      windowStart,
      healthyMinutes: 60, // 완료 창 전체 1시간 (v1 근사 — 실행 중 = 헬시)
      uptimeBonusPerHour: rangeConfig.scoring.uptimeBonusPerHour,
    }),
  );
  if (drafts.length === 0) return [];
  const persisted = await ledger.append(drafts);
  for (const se of persisted) {
    await leaderboard.applyScoringEvent(eventId, {
      teamId: se.teamId,
      type: se.type,
      pointsDelta: se.pointsDelta,
      id: se.id,
    });
  }
  // 발행은 콜백당 1회 배칭 (submissions.ts와 동일 패턴, NFR-1)
  const lb = await leaderboard.getLeaderboard(event.slug);
  await publisher.publishLeaderboard(event.slug, lb.entries);
  return persisted;
}

export async function start(): Promise<{
  app: ReturnType<typeof buildApp>;
  config: ReturnType<typeof loadConfig>;
  db: ReturnType<typeof createDb>;
  redis: Redis;
}> {
  const config = loadConfig();
  // 복원력 H-1: pg 풀 오류 → 구조화 로그. app은 createDb 이후에 생성되므로
  // 가변 바인딩으로 연결한다 (풀 오류는 비동기 발생 — 동기 구간 사이에도
  // 이벤트를 놓치지 않는다). 미연결 시 createDb가 console.error로 폴백.
  const dbLog: { log?: (obj: object, msg: string) => void } = {};
  const db = createDb(config.DATABASE_URL, config.DB_POOL_MAX, (err) => {
    if (dbLog.log) dbLog.log({ err }, 'db pool error');
    else console.error('[db] pool error:', err.message);
  });
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });

  const options: AppOptions = {
    sessionSecret: config.SESSION_SECRET,
    eventFlagSecret: config.EVENT_FLAG_SECRET,
    cookieSecure: config.cookieSecure,
    corsOrigins: config.CORS_ORIGINS,
    rateLimitMax: config.RATE_LIMIT_MAX,
    rateLimitWindowSec: config.RATE_LIMIT_WINDOW_SEC,
    logLevel: config.NODE_ENV === 'test' ? 'silent' : 'info',
    trustProxy: config.TRUST_PROXY,
    registerRateLimit: config.REGISTER_RATE_LIMIT,
  };

  // Stream B 원장: 행 → 공유 엔티티 맵핑 어댑터
  const ledgerStore = new LedgerStore(db);
  const ledger: LedgerStoreLike = {
    append: async (drafts) => (await ledgerStore.append(drafts)).map(mapScoringEvent),
  };

  // Stream B Jeopardy 순수 함수 → 소비 계약 객체 어댑터
  const jeopardyEngine: JeopardyEngineLike = {
    validateFlag: ({ flag, submitted, normalization, teamSlug, challengeSlug, eventSecret }) => {
      const normalized = normalizeFlag(submitted, normalization);
      return {
        correct: validateFlag(
          flag,
          normalized,
          teamSlug,
          challengeSlug,
          eventSecret,
          normalization,
        ),
        normalized,
      };
    },
    computeSolveEvents: async (input) => computeSolveEvents(input),
  };

  const leaderboard = createLeaderboardService(redis, db);
  const publisher = createRedisPublisher(redis);

  // A&D 인스턴스 수명주기 (M2) — servicesRoutes에 주입되는 선택적 의존.
  // H-4: 프로브 대상 호스트를 환경 변수로 — 배포 토폴로지(compose 브리지에서
  // 서버가 별도 컨테이너)에서는 INSTANCE_PROBE_HOST로 팀 컨테이너에 도달
  // 가능한 호스트를 지정해야 한다 (기본 'localhost'는 서버 자기 루프백).
  const instanceProvider = new DockerProvider({
    host: config.INSTANCE_PROBE_HOST,
    // SSRF 강화 배선 (보안 리뷰): FLAGSTORM_ALLOWED_REGISTRIES(쉼표 구분)가
    // 지정되면 이미지 레지스트리 호스트를 목록으로 제한한다. 미지정 = 구문
    // 검증만 (Docker Hub 암시적 허용) — 강제 수준은 운영 정책 선택지
    // (operations.md §2.2). 빈 토큰은 무시, 빈 배열은 미지정으로 취급된다.
    allowedRegistries: config.FLAGSTORM_ALLOWED_REGISTRIES
      ? config.FLAGSTORM_ALLOWED_REGISTRIES.split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : undefined,
  });
  const instanceManager = new InstanceManager(
    instanceProvider,
    drizzleInstanceStore(db),
  );

  // FR-A7: 아이들 TTL 회수 워커 (Finding 6 — 미시동 결함) — 주기적 스윕으로
  // 아이들 인스턴스를 정지(idleStopMin)→폐기(destroyHr)한다 (InstanceManager
  // .reapIdle). 전역 1개(모든 이벤트 스윕), 기본 TTL 30분/4시간.
  // FR-C2/FR-O4: 전이를 감사 로그에 기록한다 (시스템 액터) — 인스턴스
  // 라이프사이클 조치는 모두 감사 대상이라는 명세 요건의 와이어링.
  const ttlWorker = new TtlReclaimWorker({
    onStateChange: async (t) => {
      await db.insert(auditLog).values({
        eventId: t.eventId,
        actor: { type: 'system', name: 'ttl-reclaim' },
        action:
          t.reason === 'idle_stop' ? 'instance.idle_stop' : 'instance.idle_destroy',
        before: { status: t.from },
        after: { status: t.to, reason: t.reason, at: t.at.toISOString() },
      });
    },
    // L4/관측성 H-1: 스윕/콜백 실패를 구조화 로그 + 메트릭 카운터로 보고
    // (미배선 시 fail-silent)
    onError: (err, ctx) => {
      workerErrorsTotal.inc({ worker: 'ttl-reclaim' });
      app.log.error({ err, ...ctx }, 'ttl reclaim worker error');
    },
  });
  ttlWorker.start(instanceProvider, instanceManager);

  // ADR-004 내구성 — 원장 복원(멱등) + 이벤트별 스냅샷 스케줄러 1회 등록
  // (스냅샷 실패는 스케줄러 기본 onError로 보고 — 프로세스 alive 유지)
  const schedulers = new Map<string, SnapshotScheduler>();
  // M2: 이벤트별 A&D 헬스체크 워커 / M3: 이벤트별 KoTH 홀딩·캡처 토큰 틱
  const adWorkers = new Map<string, HealthCheckWorker>();
  const kothTimers = new Map<string, ReturnType<typeof setInterval>>();
  // KoTH 틱의 에폭 정렬 초기 타이머 (첫 틱 이후 인터벌로 승격 — 종료 시 정리)
  const kothAlignTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // M4: 이벤트별 하이브리드 페이즈 자동 전이 워커 / M5: 이벤트별 레인지
  // 업타임 보너스 틱 (+ 에폭 정렬 초기 타이머 — KoTH와 동일 수명주기)
  const phaseSchedulers = new Map<string, PhaseSchedulerWorker>();
  const rangeUptimeTimers = new Map<string, ReturnType<typeof setInterval>>();
  const rangeUptimeAlignTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  // 헬스체크 → 규칙 트리거 핸들러 (M4 T7) — 1회 생성, 전 이벤트 A&D 워커가
  // 재사용한다. 규칙 초안의 멱등 키는 evaluateRules가 생성한다
  // (hc:{instanceId}:{state}:{at} — 재시도 시 원장 dedup).
  const healthRuleTrigger = createHealthRuleTriggerHandler({
    db,
    rulesEvaluator: evaluateRules,
    ledger,
    publisher,
    leaderboard,
  });

  const ensureDurable = async (eventId: string): Promise<void> => {
    await leaderboard.restoreFromLedger(eventId);
    if (!schedulers.has(eventId)) {
      schedulers.set(
        eventId,
        startSnapshotScheduler(leaderboard, eventId, 60_000),
      );
    }
    // M2/M3 모드 워커 — 이벤트 모드에 따라 1회씩 시작 (멱등: 맵에 있으면 skip)
    const event = await db.query.events.findFirst({
      where: eq(events.id, eventId),
    });
    if (!event) return;
    const eventConfig = event.config as EventConfig;
    if (event.modes.includes('attack_defense') && !adWorkers.has(eventId)) {
      const adConfig = eventConfig.attackDefense;
      const worker = new HealthCheckWorker({
        provider: instanceProvider,
        // L4/관측성 H-1: 프로바이더 조회/개별 체크 실패를 구조화 로그 +
        // 메트릭 카운터로 보고 — 미배선 시 오류가 조용히 삼켜져 지속 실패의
        // 가시성이 사라진다
        onError: (err, ctx) => {
          workerErrorsTotal.inc({ worker: 'healthcheck' });
          app.log.error({ err, ...ctx }, 'health check worker error');
        },
        // 엔진 기반 상태 판정 (K-of-N 2-of-3) — services.ts 헤더 와이어링 가이드
        evaluateHealth: (history, result) =>
          evaluateHealthCheck({ type: 'http' }, result, history),
        // 멀티 노드 이력 공유 (Redis 해시 `hc:{instanceId}`) —
        // ioredis(hset/hgetall/del)를 RedisLike(hSet/hGetAll/del)로 어댑팅
        historyStore: new RedisHealthHistoryStore({
          hSet: (key, field, value) => redis.hset(key, field, value),
          hGetAll: (key) => redis.hgetall(key),
          del: (key) => redis.del(...(Array.isArray(key) ? key : [key])),
          // L3: INCR 기반 원자 시퀀스 (동시 append 충돌 방지) + 필드 트림
          // (ioredis hdel 필드는 string|Buffer — 숫자 필드명은 String 변환)
          incr: (key) => redis.incr(key),
          hDel: (key, ...fields) => redis.hdel(key, ...fields.map(String)),
        }),
      });
      worker.start(eventId, {
        checkIntervalSec: adConfig?.checkIntervalSec ?? 30,
        // FR-A2 (Finding 1 수정): 방어 점수는 매 체크 틱마다 누적된다 —
        // scoreEveryTick으로 매 결정적 틱 up/down에서 onScore가 방출된다.
        // 같은 틱 창 중복은 엔진의 틱 정렬 멱등 키(`ad_def:{serviceId}:{tickTs}`)가
        // 차단하므로 재시작/churn 그라인딩(H-2)도 틱당 1회로 수렴한다.
        scoreEveryTick: true,
        // NFR-1 배칭: 한 틱의 전체 인스턴스 초안을 모아 onScore를 1회 호출한다
        // (인스턴스당 원장 append/리더보드 발행 → 틱당 1회로 수렴).
        batchPerTick: true,
        // FR-A2 관측성 + M3 service_healthy 캡처 (Finding 3/M-4): 헬스 전이 시
        // 서비스 행을 갱신한다 — 인스턴스→서비스 역참조는 instances.refId
        // (ensureInstance가 service.id를 refId로 저장). up→running/true,
        // down→unhealthy/false, flaky→lastCheckAt만 갱신 (결정적 결과 보존).
        onStateChange: async (change) => {
          const [managed] = await db
            .select({ serviceId: instances.refId })
            .from(instances)
            .where(eq(instances.providerRef, String(change.instanceId)));
          if (!managed?.serviceId) return;
          const lastCheckOk =
            change.to === 'up' ? true : change.to === 'down' ? false : undefined;
          const status =
            change.to === 'up'
              ? 'running'
              : change.to === 'down'
                ? 'unhealthy'
                : undefined;
          await db
            .update(services)
            .set({
              lastCheckAt: change.at,
              ...(status !== undefined ? { status } : {}),
              ...(lastCheckOk !== undefined ? { lastCheckOk } : {}),
            })
            .where(eq(services.id, managed.serviceId));
        },
        // 결정적 헬스 전환 → 규칙 엔진 (M4 T7) — 'service_check_ok'(up)/
        // 'service_check_fail'(down) 트리거로 이벤트 scoringRules를 평가한다.
        // 규칙 평가/원장 append/리더보드 반영은 healthRuleTrigger가 담당한다.
        onRuleTrigger: async (info) => {
          await healthRuleTrigger(eventId, info);
        },
        // 결정적 전환(up/down) 틱마다 방어 점수 채점 — 워커 초안에서
        // 상태/인스턴스를 읽고 인스턴스→서비스를 역참조한 뒤, 엔진 틱 이벤트를
        // 원장 append → 리더보드 반영 → 발행(콜백당 1회 배칭)한다.
        // batchPerTick 워커와 짝을 이뤄 틱당 쿼리 수를 O(인스턴스) → O(1)로
        // 줄인다 (NFR-1): 역참조/서비스/팀 카운트를 inArray 배치 조회 1회씩.
        onScore: async (drafts) => {
          // L-4/M3 (Finding 12): 이벤트 종료(finished/archived) 후 채점 중단 —
          // 종료 후 리더보드 드립트 방지. 클로저 event는 갱신 전이므로 매
          // 콜백마다 현재 상태를 다시 조회한다.
          const current = await db.query.events.findFirst({
            where: eq(events.id, eventId),
          });
          if (!current || !isScoringActiveStatus(current.status)) return;
          if (drafts.length === 0) return;
          // 배치당 시각 1회 — tickTs는 체크 주기 경계 정렬이라(엔진 문서화)
          // 같은 배치의 모든 초안이 동일 틱 키를 갖는다 (경계 일관성).
          const now = new Date();
          // 인스턴스 → 서비스 역참조는 instances.refId (ensureInstance가
          // service.id를 refId로 저장 — providerRef = 프로바이더 핸들 id).
          // 배치 조회: 같은 providerRef는 첫 행 우선 (기존 건별 쿼리와 동일 의미).
          const providerRefs = [
            ...new Set(drafts.map((d) => String(d.subject.instanceId))),
          ];
          const instanceRows = await db
            .select({ providerRef: instances.providerRef, serviceId: instances.refId })
            .from(instances)
            .where(inArray(instances.providerRef, providerRefs));
          const serviceIdByRef = new Map<string, string>();
          for (const r of instanceRows) {
            const ref = String(r.providerRef);
            if (r.serviceId && !serviceIdByRef.has(ref)) {
              serviceIdByRef.set(ref, r.serviceId);
            }
          }
          const serviceIds = [...new Set(serviceIdByRef.values())];
          const serviceRows =
            serviceIds.length > 0
              ? await db
                  .select()
                  .from(services)
                  .where(inArray(services.id, serviceIds))
              : [];
          const serviceById = new Map(serviceRows.map((s) => [s.id, s]));
          // FR-A13 (Finding 11/코드 리뷰 M4): 레이트 조이너 공평성 — 팀의
          // 서비스 수로 나눈 정규화 인자(순수 엔진 함수 normalizeServiceCount
          // = 1/max(1,count))를 틱 점수에 곱한다. 팀별 카운트도 배치 조회.
          const teamIds = [...new Set(serviceRows.map((s) => s.teamId))];
          const countRows =
            teamIds.length > 0
              ? await db
                  .select({
                    teamId: services.teamId,
                    count: sql<number>`COUNT(*)::int`,
                  })
                  .from(services)
                  .where(
                    and(
                      eq(services.eventId, event.id),
                      inArray(services.teamId, teamIds),
                    ),
                  )
                  .groupBy(services.teamId)
              : [];
          const countByTeam = new Map(countRows.map((r) => [r.teamId, r.count]));
          const scaledDrafts = drafts.flatMap((draft) => {
            const state = draft.subject.state as 'up' | 'down';
            const serviceId = serviceIdByRef.get(String(draft.subject.instanceId));
            if (!serviceId) return [];
            const service = serviceById.get(serviceId);
            if (!service) return [];
            // 엔진의 틱 기반 방어 점수 (멱등 키 `ad_def:{serviceId}:{tickTs}` —
            // 같은 틱 창 중복 지급 차단). down + 페널티 미설정 → 빈 배열.
            const tickDrafts = computeDefenseTickEvents({
              eventId: event.id,
              teamId: service.teamId,
              service: {
                id: service.id,
                name: service.name,
                weights: service.weights as { attack: number; defense: number },
              },
              checkIntervalSec: adConfig?.checkIntervalSec ?? 30,
              defenseRatePerSec: adConfig?.defenseRatePerSec ?? 1,
              lastCheckOk: state === 'up',
              now,
              downtimePenaltyPerMin: adConfig?.downtimePenaltyPerMin,
            });
            const factor = normalizeServiceCount(countByTeam.get(service.teamId) ?? 0);
            return tickDrafts.map((d) => ({
              ...d,
              pointsDelta: Math.floor(d.pointsDelta * factor),
            }));
          });
          // 원장 append는 배칭 호출 1회 (LedgerStore.append가 키당 행 1회 보장)
          const persisted = await ledger.append(scaledDrafts);
          for (const se of persisted) {
            await leaderboard.applyScoringEvent(event.id, {
              teamId: se.teamId,
              type: se.type,
              pointsDelta: se.pointsDelta,
              id: se.id,
            });
          }
          // 발행은 콜백당 1회 배칭 (submissions.ts와 동일 패턴, NFR-1) —
          // batchPerTick으로 인스턴스당 발행 → 틱당 발행 1회로 수렴한다.
          const lb = await leaderboard.getLeaderboard(event.slug);
          await publisher.publishLeaderboard(event.slug, lb.entries);
        },
      });
      adWorkers.set(eventId, worker);
    }
    // 재진입 가드 (M-1/H2): kothTimers는 에폭 정렬 콜백(최대 60초 후)에서
    // 채워지므로 가드로 부적합 — kothAlignTimers는 이 블록의 동기 경로에서
    // 설정된다. 동시 호출(부트스트랩 vs PATCH, 겹치는 PATCH)에도 워커가
    // 1회만 등록된다.
    if (event.modes.includes('koth') && !kothAlignTimers.has(eventId)) {
      // M3 — 60초 틱: 홀딩 점수 누적(FR-K2) + 캡처 토큰 만료 평가(FR-K3/K7)
      // + AFK 홀더 자동 해제(FR-K8, Finding 8). 원장→리더보드→발행은 accrue
      // 내부에서 처리된다 (멱등 키로 dedup).
      // H4 (code-quality): 홀딩+토큰 평가/영속/발행을 accrueKothTick 단일
      // 패스로 합친다 (기존 3호출은 틱당 발행 2회). 자동 해제는 고유한
      // 부수효과(상태 갱신/감사/피드)가 있어 같은 틱에서 별도로 호출한다
      // (hills.ts 헤더 문서화).
      const kothTick = (): void => {
        void accrueKothTick(deps, eventId).catch((err) => {
          app.log.error({ err }, 'koth tick accrual failed');
        });
        void autoReleaseKothHills(deps, eventId).catch((err) => {
          app.log.error({ err }, 'koth auto-release failed');
        });
      };
      // CRITICAL (Finding 2/수정 8): 틱을 60초 에폭 경계에 정렬한다 —
      // 정렬되지 않은 setInterval(60_000)은 이벤트 전이 위상에서 시작해 각
      // 홀딩 창을 "첫 방출 시점"의 부분 경유 시간으로 동결한다(평균 ~50%
      // 과소 크레딧, 시뮬레이션 실증). 에폭 경계까지 초기 지연 후 60초
      // 인터벌이면 전 창이 풀 크레딧을 받는다 (hills.ts 헤더 가이드 참조).
      const alignMs = 60_000 - (Date.now() % 60_000);
      const alignTimer = setTimeout(() => {
        kothTick();
        const timer = setInterval(() => {
          // L-4/M3 (Finding 12): 이벤트 종료(finished/archived) 시 워커 정지 —
          // 종료 후 드립트 방지. 상태 조회 실패는 이번 틱만 건너뛴다.
          void db.query.events
            .findFirst({ where: eq(events.id, eventId) })
            .then((ev) => {
              if (!ev || !isScoringActiveStatus(ev.status)) {
                const t = kothTimers.get(eventId);
                if (t) {
                  clearInterval(t);
                  kothTimers.delete(eventId);
                  app.log.info(
                    { eventId },
                    'koth worker stopped (event finished/archived)',
                  );
                }
                return;
              }
              kothTick();
            })
            .catch((err) => {
              app.log.error({ err }, 'koth tick status check failed');
            });
        }, 60_000);
        // 종료 드레이닝을 막지 않도록 unref — shutdown에서 clearInterval
        timer.unref();
        kothTimers.set(eventId, timer);
      }, alignMs);
      // 정렬 타이머도 unref — shutdown에서 clearTimeout (미정리 시 유령 틱)
      alignTimer.unref();
      kothAlignTimers.set(eventId, alignTimer);
    }
    if (event.modes.includes('hybrid') && !phaseSchedulers.has(eventId)) {
      // M4 T5 — 하이브리드 페이즈 자동 전이 워커: 만기 판정(upcoming→start,
      // active→complete)은 워커가, 실제 전이는 performPhaseTransition이 담당한다
      // (상태 머신 검증 → 잘못된 전이는 skip, 멱등). 시스템 액터로 전이한다.
      const phaseScheduler = new PhaseSchedulerWorker({
        db,
        performTransition: (eid, pid, action, actor, now) =>
          performPhaseTransition(
            { db, ledger, rulesEvaluator: evaluateRules, publisher, leaderboard },
            eid,
            pid,
            action,
            actor,
            now,
          ),
        now: () => new Date(),
        // 관측성 H-1: 전이 실패를 구조화 로그 + 메트릭 카운터로 보고
        onError: (err, ctx) => {
          workerErrorsTotal.inc({ worker: 'phase-scheduler' });
          app.log.error({ err, ...ctx }, 'phase scheduler transition failed');
        },
      });
      phaseScheduler.start(eventId, { sweepIntervalSec: 60 });
      phaseSchedulers.set(eventId, phaseScheduler);
    }
    // 재진입 가드 (M-1/H2): rangeUptimeTimers는 에폭 정렬 콜백에서 채워지므로
    // koth와 동일하게 동기 설정되는 rangeUptimeAlignTimers로 가드한다.
    if (event.modes.includes('cyber_range') && !rangeUptimeAlignTimers.has(eventId)) {
      // M5 — 60초 에폭 정렬 틱: 직전 완료 1시간 창의 업타임 보너스 accrual
      // (accrueRangeUptimeBonus — 엔진 멱등 키 `range-up:{teamId}:{windowStart}`,
      // 팀당 시간당 1회). 헬시 판정 v1 근사는 함수 문서화 참조.
      const accrueRangeUptime = async (): Promise<void> => {
        const current = await db.query.events.findFirst({
          where: eq(events.id, eventId),
        });
        if (!current) return;
        // L-4/M3: 이벤트 종료(finished/archived) 시 워커 정지 — 드립트 방지
        if (!isScoringActiveStatus(current.status)) {
          const t = rangeUptimeTimers.get(eventId);
          if (t) {
            clearInterval(t);
            rangeUptimeTimers.delete(eventId);
            app.log.info(
              { eventId },
              'range uptime worker stopped (event finished/archived)',
            );
          }
          return;
        }
        await accrueRangeUptimeBonus(
          { db, ledger, publisher, leaderboard },
          eventId,
        );
      };
      // 에폭 정렬 (KoTH 틱과 동일 패턴): 경계까지 초기 지연 후 인터벌 + 즉시 1회
      const rangeAlignMs = 60_000 - (Date.now() % 60_000);
      const rangeAlignTimer = setTimeout(() => {
        const timer = setInterval(() => {
          void accrueRangeUptime().catch((err) => {
            app.log.error({ err }, 'range uptime accrual failed');
          });
        }, 60_000);
        // 종료 드레이닝을 막지 않도록 unref — shutdown에서 clearInterval
        timer.unref();
        rangeUptimeTimers.set(eventId, timer);
        void accrueRangeUptime().catch((err) => {
          app.log.error({ err }, 'range uptime accrual failed');
        });
      }, rangeAlignMs);
      // 정렬 타이머도 unref — shutdown에서 clearTimeout
      rangeAlignTimer.unref();
      rangeUptimeAlignTimers.set(eventId, rangeAlignTimer);
    }
  };

  // 스케일아웃 준비 게이트 (성능/부하 리뷰): /readyz가 부트스트랩 완료
  // (활성 이벤트 리더보드 복원 + 모드 워커 등록)를 반영한다. listen 직전
  // 설정되지만, 미래의 비동기 부트스트랩 경로에서도 게이트가 유지되게 플래그로 둔다.
  let bootstrapComplete = false;

  const deps: AppDeps = {
    db,
    redis,
    ledger,
    jeopardyEngine,
    rulesEvaluator: evaluateRules,
    publisher,
    leaderboard,
    instanceManager,
    // M5: rangesRoutes가 소비하는 선택 프로바이더 의존 (스냅샷/엔드포인트
    // 조회 — DockerProvider는 snapshotInstance 미구현 시 메타데이터 폴백)
    provider: instanceProvider,
    onEventWentLive: ensureDurable,
    readinessChecks: [
      {
        // 마이그레이션 적용 확인 — 코어 도메인 테이블 존재 (마이그레이션
        // 미적용 레플리카가 트래픽받는 것을 차단)
        name: 'migrations',
        check: async () => {
          // db.execute는 pg QueryResult({ rows, rowCount, ... })를 반환한다 —
          // 행 배열이 아니므로 .rows[0]로 접근해야 한다 (배열로 캐스트하면
          // rows[0]이 항상 undefined라 테이블 존재 여부와 무관하게 fail).
          const result = (await db.execute(
            sql`SELECT COUNT(*)::int AS cnt FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('events', 'scoring_events', 'instances')`,
          )) as unknown as { rows: Array<{ cnt: number }> };
          return Number(result.rows[0]?.cnt ?? 0) === 3;
        },
      },
      {
        // 활성 이벤트 리더보드 복원 + 모드 워커 등록 완료
        name: 'bootstrap',
        check: async () => bootstrapComplete,
      },
    ],
  };

  const app = buildApp(deps, options);

  // 복원력 H-1: db 풀 오류 리스너를 구조화 로거로 승격 (buildApp 이후 연결)
  dbLog.log = (obj, msg) => app.log.error(obj, msg);

  // Redis 연결 오류는 프로세스를 죽이지 않는다 (NFR-7) — ioredis는 'error'
  // 이벤트가 리스너 없이 발생하면 unhandled EventEmitter 오류로 throw한다.
  // 연결은 비동기이므로 buildApp 직후 리스너 부착이면 이벤트를 놓치지 않는다.
  redis.on('error', (err) => {
    app.log.error({ err }, 'redis connection error');
  });

  // 이미 live/scoring인 이벤트에 대해 내구성 확보 + 모드 워커 시작
  const activeEvents = await db
    .select({ id: events.id })
    .from(events)
    .where(inArray(events.status, ['live', 'scoring']));
  for (const ev of activeEvents) {
    await ensureDurable(ev.id);
  }
  // /readyz bootstrap 게이트 열기 (복원 + 워커 등록 완료)
  bootstrapComplete = true;

  // WebSocket 제출 — HTTP 라우트와 동일한 채점 코어를 공유한다.
  // 관측성 M-1: 실패 상세는 서버 로그로 (클라이언트는 일반 메시지 수신).
  await registerWs(app, {
    redis,
    leaderboard,
    authSecret: options.sessionSecret,
    onSubmit: createWsSubmitHandler(deps, options, (err, ctx) =>
      app.log.error({ err, ...ctx }, 'ws submit failed'),
    ),
    // 보안 M-3: WS 역할은 토큰의 role 클레임 대신 DB 사용자 행에서 재확인 —
    // 역할 변경(admin→player 등)이 토큰 만료(TOKEN_TTL)를 기다리지 않고
    // 다음 WS 연결부터 admin 채널 게이팅에 반영된다.
    loadUserRole: async (userId) => {
      const rows = await db
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return rows[0]?.role ?? null;
    },
    // 보안 M2: 레이트 리밋 신원을 팀 단위로 해결 — REST의
    // `rl:{event.id}:{team.id}:submits`와 같은 quota 버킷을 공유한다.
    // 팀 없으면 null → ws.ts가 auth.teamId/userId로 폴백 (기존 동작).
    resolveRateLimitIdentity: async (userId, eventSlug) => {
      const ev = await db.query.events.findFirst({
        where: eq(events.slug, eventSlug),
      });
      if (!ev) return null;
      const userTeams = await findUserTeamsInEvent(db, userId, ev.id);
      return userTeams[0]?.team.id ?? null;
    },
  });

  await app.listen({ port: config.PORT, host: config.HOST });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    // 10초 내 종료되지 않으면 강제 종료 (드레이닝 데드라인)
    const timer = setTimeout(() => process.exit(1), 10_000);
    timer.unref();
    try {
      await app.close();
      for (const scheduler of schedulers.values()) scheduler.stop();
      // M2/M3 모드 워커 정리 — 헬스체크 워커 정지 + KoTH 틱 인터벌/정렬
      // 타이머 해제 + TTL 회수 워커 정지 (FR-A7)
      for (const worker of adWorkers.values()) worker.stop();
      for (const kothTimer of kothTimers.values()) clearInterval(kothTimer);
      for (const alignTimer of kothAlignTimers.values())
        clearTimeout(alignTimer);
      // M4 페이즈 스케줄러 + M5 레인지 업타임 워커 정리 (동일 수명주기 패턴)
      for (const ps of phaseSchedulers.values()) ps.stop();
      for (const t of rangeUptimeTimers.values()) clearInterval(t);
      for (const t of rangeUptimeAlignTimers.values()) clearTimeout(t);
      ttlWorker.stop();
      redis.disconnect();
      await db.$client.end();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'shutdown failed');
      process.exit(1);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  return { app, config, db, redis };
}

// 직접 실행 시에만 부트스트랩 (모듈 import 시 자동 실행 방지)
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  start().catch((err) => {
    console.error('failed to start FlagStorm server:', err);
    process.exit(1);
  });
}