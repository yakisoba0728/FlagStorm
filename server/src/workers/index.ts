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
import type { ScoringEventDraft } from '../ledger/types.js';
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
  type HealthStateChange,
} from './healthcheck.js';
import { TtlReclaimWorker } from './ttl-reclaim.js';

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
  HealthState,
  HealthStateChange,
  RedisLike,
} from './healthcheck.js';
export { TtlReclaimWorker } from './ttl-reclaim.js';
export type { TtlReclaimStartOptions, TtlReclaimWorkerDeps } from './ttl-reclaim.js';

export interface EventWorkerEntry {
  healthWorker: HealthCheckWorker;
  ttlWorker: TtlReclaimWorker;
  instanceManager: InstanceManager;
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
  /** 초안 점수 오버라이드 (이벤트 설정에서 계산해 주입) */
  points?: { up?: number; down?: number };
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
      ...(opts.points ? { points: opts.points } : {}),
    });
    ttlWorker.start(deps.provider, instanceManager, {
      ...(opts.sweepIntervalSec !== undefined ? { sweepIntervalSec: opts.sweepIntervalSec } : {}),
      ...(opts.instanceTtl ? { ttl: opts.instanceTtl } : {}),
    });

    const entry: EventWorkerEntry = { healthWorker, ttlWorker, instanceManager };
    registry.set(eventId, entry);
    return entry;
  }

  function stopEvent(eventId: string): void {
    const entry = registry.get(eventId);
    if (!entry) return;
    entry.healthWorker.stop();
    entry.ttlWorker.stop();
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