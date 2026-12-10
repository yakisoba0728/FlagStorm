/**
 * 워커 배럴 + createWorkers — 이벤트별 워커 레지스트리와 graceful shutdown.
 *
 * 등록 구조: eventId → { healthWorker, ttlWorker } (과제 명세).
 * - startEvent(eventId, opts): 헬스체크 + TTL 회수 워커를 생성/시작하고 레지스트리에 등록.
 * - stopEvent(eventId) / stopAll(): 인터벌 정리 (멱등).
 *
 * 통합 메모 (Stream A 계층):
 * - onScore 콜백에서 원장 append(ledgerAppend)와 퍼블리시(publisher)를 연결한다.
 *   워커는 ScoringEventDraft[]만 반환하므로 엔진/영속화 스트림과 결합되지 않는다.
 * - 헬스 상태 판정을 Stream E 엔진으로 교체하려면 HealthCheckWorker의
 *   evaluateHealth 주입 지점을 사용한다 (workers/healthcheck.ts 상단 주석).
 */
import { eq } from 'drizzle-orm';
import type { ScoringEventDraft } from '../ledger/types.js';
import type { ScoringRule } from '@flagstorm/shared';
import type { AppDeps } from '../app.js';
import type { Db } from '../db/client.js';
import { events as eventsTable, teams as teamsTable } from '../db/schema.js';
import {
  InstanceManager,
  MemoryInstanceStore,
  type InstanceStore,
  type InstanceTtlConfig,
  type RunnerProvider,
  type TtlTransition,
} from '../providers/index.js';
import {
  HealthCheckWorker,
  type EvaluateHealthFn,
  type HealthHistoryStore,
  type HealthRuleTriggerInfo,
  type HealthStateChange,
} from './healthcheck.js';
import { TtlReclaimWorker } from './ttl-reclaim.js';
import {
  PhaseSchedulerWorker,
  type PhaseSchedulerDeps,
  type PhaseSchedulerTickResult,
} from './phase-scheduler.js';

export {
  HealthCheckWorker,
  MemoryHealthHistoryStore,
  RedisHealthHistoryStore,
  defaultEvaluateHealth,
  HEALTH_CHECK_DEFAULT_K,
  HEALTH_CHECK_DEFAULT_N,
} from './healthcheck.js';
export type {
  EvaluateHealthFn,
  HealthCheckWorkerOptions,
  HealthEvaluation,
  HealthHistoryStore,
  HealthRuleTriggerInfo,
  HealthState,
  HealthStateChange,
  RedisLike,
} from './healthcheck.js';
export { TtlReclaimWorker } from './ttl-reclaim.js';
export type { TtlReclaimStartOptions, TtlReclaimWorkerDeps } from './ttl-reclaim.js';
export {
  PhaseSchedulerWorker,
  PHASE_SCHEDULER_ACTOR,
  type PhaseSchedulerDeps,
  type PhaseSchedulerTickResult,
} from './phase-scheduler.js';

export interface EventWorkerEntry {
  healthWorker: HealthCheckWorker;
  ttlWorker: TtlReclaimWorker;
  instanceManager: InstanceManager;
  /** 하이브리드 페이즈 자동 전이 워커 (M4 T5 — phaseScheduler deps 제공 시에만 생성) */
  phaseScheduler?: PhaseSchedulerWorker;
}

/** 페이즈 스케줄러 설정 — 전이 실행기는 주입 (통상 performPhaseTransition 바인딩) */
export interface PhaseSchedulerConfig {
  db: Db;
  /** 전이 실행기 — performPhaseTransition(api/phases.ts)을 AppDeps와 바인딩해 주입 */
  performTransition: PhaseSchedulerDeps['performTransition'];
  /** 스윕 주기(초), 기본 60 */
  sweepIntervalSec?: number;
  onError?: PhaseSchedulerDeps['onError'];
  onTick?: PhaseSchedulerDeps['onTick'];
}

export interface CreateWorkersDeps {
  provider: RunnerProvider;
  /** 인스턴스 스토어 (미지정 시 인메모리 — dev/테스트). 운영은 drizzleInstanceStore(db) */
  store?: InstanceStore;
  /** 상태 판정 콜백 오버라이드 (모든 이벤트 워커에 적용, 기본 내장 2-of-3) */
  evaluateHealth?: EvaluateHealthFn;
  /** 헬스 이력 스토어 오버라이드 (멀티 노드는 Redis 권장) */
  historyStore?: HealthHistoryStore;
  /** 테스트 주입용 시계 */
  now?: () => Date;
  /** 하이브리드 페이즈 스케줄러 (M4 T5 — 미지정 시 페이즈 워커 미생성, 하위 호환) */
  phaseScheduler?: PhaseSchedulerConfig;
}

export interface StartEventOptions {
  checkIntervalSec?: number;
  /** 이벤트 설정 AttackDefenseEventConfig.instanceTtl 대응 */
  instanceTtl?: Partial<InstanceTtlConfig>;
  /** 스윕 주기(초), 기본 60 */
  sweepIntervalSec?: number;
  /** 결정적 상태 전환 시 채점 초안 콜백 (원장 append 연결 지점) */
  onScore?: (drafts: ScoringEventDraft[]) => Promise<void> | void;
  /** 헬스 상태 전이 콜백 (감사/퍼블리시 연결 지점) */
  onHealthStateChange?: (change: HealthStateChange) => Promise<void> | void;
  /** TTL 회수 전이 콜백 (감사/퍼블리시 연결 지점) */
  onTtlStateChange?: (transition: TtlTransition) => Promise<void> | void;
  /**
   * 결정적 헬스 전환 시 규칙 트리거 발동 (M4 T7) — 'service_check_ok'/'service_check_fail'.
   * 미지정 시 규칙 트리거 미발동. 통상 createHealthRuleTriggerHandler가 반환한
   * 핸들러를 (eventId, info) 시그니처로 연결한다.
   */
  onRuleTrigger?: (
    eventId: string,
    info: HealthRuleTriggerInfo,
  ) => Promise<void> | void;
  /** 초안 점수 오버라이드 (이벤트 설정에서 계산해 주입) */
  points?: { up?: number; down?: number };
  /** 페이즈 스케줄러 스윕 주기(초) override (phaseScheduler deps가 있을 때만 사용) */
  phaseSweepIntervalSec?: number;
}

export interface WorkerRegistry {
  /** 이벤트 워커 시작(또는 재생성) — 이미 있으면 교체 */
  startEvent(eventId: string, opts?: StartEventOptions): EventWorkerEntry;
  get(eventId: string): EventWorkerEntry | undefined;
  stopEvent(eventId: string): void;
  /** 전체 정리 (graceful shutdown) — 멱등 */
  stopAll(): void;
  /** 등록된 이벤트 id 목록 */
  eventIds(): string[];
}

export function createWorkers(deps: CreateWorkersDeps): WorkerRegistry {
  const registry = new Map<string, EventWorkerEntry>();
  const store = deps.store ?? new MemoryInstanceStore();
  const now = deps.now ?? (() => new Date());

  function startEvent(eventId: string, opts: StartEventOptions = {}): EventWorkerEntry {
    stopEvent(eventId); // 재생성 시 이전 워커 정리

    const instanceManager = new InstanceManager(deps.provider, store, { now });
    const healthWorker = new HealthCheckWorker({
      provider: deps.provider,
      ...(deps.evaluateHealth ? { evaluateHealth: deps.evaluateHealth } : {}),
      ...(deps.historyStore ? { historyStore: deps.historyStore } : {}),
      now,
    });
    const ttlWorker = new TtlReclaimWorker({
      now,
      ...(opts.onTtlStateChange ? { onStateChange: opts.onTtlStateChange } : {}),
    });

    healthWorker.start(eventId, {
      ...(opts.checkIntervalSec !== undefined ? { checkIntervalSec: opts.checkIntervalSec } : {}),
      ...(opts.onScore ? { onScore: opts.onScore } : {}),
      ...(opts.onHealthStateChange ? { onStateChange: opts.onHealthStateChange } : {}),
      // 워커의 onRuleTrigger(info) → StartEventOptions의 (eventId, info)로 eventId 바인딩
      ...(opts.onRuleTrigger
        ? { onRuleTrigger: (info: HealthRuleTriggerInfo) => opts.onRuleTrigger!(eventId, info) }
        : {}),
      ...(opts.points ? { points: opts.points } : {}),
    });
    ttlWorker.start(deps.provider, instanceManager, {
      ...(opts.sweepIntervalSec !== undefined ? { sweepIntervalSec: opts.sweepIntervalSec } : {}),
      ...(opts.instanceTtl ? { ttl: opts.instanceTtl } : {}),
    });

    // 하이브리드 페이즈 스케줄러 (M4 T5) — deps 제공 시에만 생성 (하위 호환)
    let phaseScheduler: PhaseSchedulerWorker | undefined;
    if (deps.phaseScheduler) {
      phaseScheduler = new PhaseSchedulerWorker({
        db: deps.phaseScheduler.db,
        performTransition: deps.phaseScheduler.performTransition,
        now,
        ...(deps.phaseScheduler.onError ? { onError: deps.phaseScheduler.onError } : {}),
        ...(deps.phaseScheduler.onTick ? { onTick: deps.phaseScheduler.onTick } : {}),
      });
      phaseScheduler.start(eventId, {
        sweepIntervalSec:
          opts.phaseSweepIntervalSec ?? deps.phaseScheduler.sweepIntervalSec,
      });
    }

    const entry: EventWorkerEntry = { healthWorker, ttlWorker, instanceManager, ...(phaseScheduler ? { phaseScheduler } : {}) };
    registry.set(eventId, entry);
    return entry;
  }

  function stopEvent(eventId: string): void {
    const entry = registry.get(eventId);
    if (!entry) return;
    entry.healthWorker.stop();
    entry.ttlWorker.stop();
    entry.phaseScheduler?.stop();
    registry.delete(eventId);
  }

  return {
    startEvent,
    get: (eventId) => registry.get(eventId),
    stopEvent,
    stopAll() {
      for (const id of [...registry.keys()]) stopEvent(id);
    },
    eventIds: () => [...registry.keys()],
  };
}

/**
 * 헬스체크 규칙 트리거 핸들러 (M4 T7, §3.5.5) — 결정적 헬스 전환을 규칙 엔진에
 * 배선한다: 'service_check_ok'(up) / 'service_check_fail'(down) 트리거로 이벤트의
 * scoringRules를 평가하고, RULE_EFFECT 초안을 원장에 append + 리더보드 반영/발행한다.
 *
 * 사용법 (index.ts 와이어링):
 *   const onHealthRule = createHealthRuleTriggerHandler(deps);
 *   workers.startEvent(ev.id, { onRuleTrigger: onHealthRule, ... });
 *   // 시그니처: (eventId, info: HealthRuleTriggerInfo) => Promise<void>
 *
 * 멱등성 (ADR-004): 규칙 초안의 멱등 키는 evaluateRules가 생성하며, subject의
 * uniqueRef를 `hc:{instanceId}:{state}:{at}`로 고정한다 — 같은 전환 재발화는
 * 원장 UNIQUE 키로 dedup된다. 규칙 없는 이벤트는 평가를 건너뛴다 (성능).
 */
export function createHealthRuleTriggerHandler(
  deps: Pick<
    AppDeps,
    'db' | 'rulesEvaluator' | 'ledger' | 'leaderboard' | 'publisher'
  >,
): (eventId: string, info: HealthRuleTriggerInfo) => Promise<void> {
  return async (eventId: string, info: HealthRuleTriggerInfo): Promise<void> => {
    const event = await deps.db.query.events.findFirst({
      where: eq(eventsTable.id, eventId),
    });
    if (!event) return;
    const rules = (event.scoringRules ?? []) as ScoringRule[];
    if (rules.length === 0) return;

    // 팀 슬러그 해석 (규칙 조건 field:'team'은 슬러그 비교 — evalTeam)
    let teamSlug: string | null = null;
    if (info.teamId) {
      const team = await deps.db.query.teams.findFirst({
        where: eq(teamsTable.id, info.teamId),
      });
      teamSlug = team?.slug ?? null;
    }

    const result = await deps.rulesEvaluator(rules, {
      trigger: info.name,
      subject: {
        eventId: event.id,
        teamId: info.teamId,
        teamSlug,
        instanceId: info.instanceId,
        instanceName: info.instanceName,
        state: info.state,
        health: info.health,
        // 결정적 멱등 키 성분 (재시도 안전): 인스턴스 × 상태 × 전이 시각
        uniqueRef: `hc:${info.instanceId}:${info.state}:${info.at.toISOString()}`,
      },
      context: {
        eventId: event.id,
        startsAt: event.startsAt ? event.startsAt.toISOString() : null,
        now: info.at.toISOString(),
      },
    });

    if (result.events.length === 0) return;
    const persisted = await deps.ledger.append(result.events);
    for (const se of persisted) {
      await deps.leaderboard.applyScoringEvent(event.id, {
        teamId: se.teamId,
        type: se.type,
        pointsDelta: se.pointsDelta,
        id: se.id,
      });
    }
    const lb = await deps.leaderboard.getLeaderboard(event.slug);
    await deps.publisher.publishLeaderboard(event.slug, lb.entries);
  };
}