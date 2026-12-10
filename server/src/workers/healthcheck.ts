/**
 * HealthCheckWorker — 이벤트별 주기 헬스체크 워커 (FR-A2/A10).
 *
 * 설계 원칙:
 * - Stream B/E 엔진 파일을 직접 import하지 않는다 (통합 시 교체 지점만 제공).
 *   상태 판정은 주입 가능한 `evaluateHealth(history, result)` 콜백이 담당하며,
 *   기본값은 내장 K-of-N(2-of-3) 구현이다.
 *   통합 시 Stream E의 `engines/attackdefense.ts` evaluateHealthCheck로 교체:
 *   `(history, result) => evaluateHealthCheck(config, result, history).state`
 * - 채점 이벤트는 `onScore(drafts)` 콜백으로 방출한다. 영속화(원장 append)와
 *   실시간 퍼블리시는 호출자(Stream A 통합 계층)가 ledgerAppend/publisher를
 *   주입한 콜백으로 처리한다 — 워커는 부수효과 없는 판정+초안 생성에만 집중.
 * - 멱등성: 결정적 상태 전환에서만 이벤트를 방출하고, 초안에 결정적
 *   멱등성 키(`hc:{instanceId}:{n}:{state}`)를 부여한다. 같은 상태 반복은
 *   중복 이벤트를 만들지 않는다 (원장 중복 키 방지, data-model §3.2).
 *
 * 인스턴스 상태 갱신: 워커는 인스턴스별 헬스 상태(up/down/flaky_*)를 내부
 * 추적하고 `getHealthState()`로 노출한다. Service.status 같은 도메인 상태와의
 * 매핑(예: down → 'unhealthy')은 호출자 계층의 책임이다.
 */
import type { HealthCheckConfig } from '@flagstorm/shared';
import type { ScoringEventDraft } from '../ledger/types.js';
import type { HealthProbeResult, InstanceHandle, RunnerProvider } from '../providers/types.js';

// ─────────────────────────────────────────────
// 상태 판정 계약 (K-of-N, FR-A10)
// ─────────────────────────────────────────────

export type HealthState = 'up' | 'down' | 'flaky_up' | 'flaky_down';

export interface HealthEvaluation {
  state: HealthState;
  consecutiveOk: number;
  consecutiveFail: number;
}

/**
 * 상태 판정 함수 — 과거 이력(history, 과거→현재 순)과 현재 결과를 받아
 * 결정적 상태를 반환한다. 기본값은 내장 2-of-3 K-of-N 규칙이다.
 */
export type EvaluateHealthFn = (
  history: Array<{ ok: boolean }>,
  result: HealthProbeResult,
) => HealthEvaluation;

/** 결정적 판정에 필요한 연속 동일 결과 수 K (기본 2, FR-A10) */
export const HEALTH_CHECK_DEFAULT_K = 2;
/** 방향성 판정(성공/실패 우세) 참조 창 크기 N (기본 3, "2-of-3") */
export const HEALTH_CHECK_DEFAULT_N = 3;

/**
 * 내장 K-of-N(2-of-3) 상태 판정기 — Stream E 엔진 미도입 시 기본값.
 * 시맨틱은 engines/attackdefense.ts evaluateHealthCheck와 동일하다:
 * - 성공 스텔러트 ≥ K → 'up', 실패 스텔러트 ≥ K → 'down'
 * - 그 외: 최근 N 창의 우세 방향 → 'flaky_up'/'flaky_down'
 */
export function defaultEvaluateHealth(
  history: Array<{ ok: boolean }>,
  result: HealthProbeResult,
): HealthEvaluation {
  const outcomes = [...history.map((h) => h.ok), result.ok];

  let consecutiveOk = 0;
  let consecutiveFail = 0;
  for (let i = outcomes.length - 1; i >= 0; i--) {
    const ok = outcomes[i]!;
    if (ok && consecutiveFail === 0) consecutiveOk++;
    else if (!ok && consecutiveOk === 0) consecutiveFail++;
    else break;
  }

  const window = outcomes.slice(Math.max(0, outcomes.length - HEALTH_CHECK_DEFAULT_N));
  const windowOk = window.filter(Boolean).length;
  const windowFail = window.length - windowOk;

  let state: HealthState;
  if (consecutiveOk >= HEALTH_CHECK_DEFAULT_K) state = 'up';
  else if (consecutiveFail >= HEALTH_CHECK_DEFAULT_K) state = 'down';
  else if (windowOk > windowFail) state = 'flaky_up';
  else if (windowFail > windowOk) state = 'flaky_down';
  else state = result.ok ? 'flaky_up' : 'flaky_down';

  return { state, consecutiveOk, consecutiveFail };
}

// ─────────────────────────────────────────────
// 헬스 이력 스토어 (K-of-N 히스토리 보존)
// ─────────────────────────────────────────────

export interface HealthHistoryStore {
  load(instanceId: string): Promise<Array<{ ok: boolean }>>;
  append(instanceId: string, result: { ok: boolean }): Promise<void>;
  clear(instanceId: string): Promise<void>;
}

/** 이력 창 상한 — 무한 성장 방지 (K-of-N에 필요한 것보다 크게) */
const HISTORY_CAP = 50;

/** 인메모리 이력 스토어 (단일 노드/테스트 기본값) */
export class MemoryHealthHistoryStore implements HealthHistoryStore {
  private readonly rows = new Map<string, Array<{ ok: boolean }>>();

  async load(instanceId: string): Promise<Array<{ ok: boolean }>> {
    return [...(this.rows.get(instanceId) ?? [])];
  }

  async append(instanceId: string, result: { ok: boolean }): Promise<void> {
    const list = this.rows.get(instanceId) ?? [];
    list.push({ ok: result.ok });
    if (list.length > HISTORY_CAP) list.splice(0, list.length - HISTORY_CAP);
    this.rows.set(instanceId, list);
  }

  async clear(instanceId: string): Promise<void> {
    this.rows.delete(instanceId);
  }
}

/**
 * Redis 최소 클라이언트 계약 — ioredis가 구조적으로 만족한다.
 * 키 규약: `hc:{instanceId}` 해시 (data-model §2), 필드 = 순번(문자열 숫자).
 */
export interface RedisLike {
  hSet(key: string, field: string | number, value: string | number): Promise<unknown>;
  hGetAll(key: string): Promise<Record<string, string>>;
  del(key: string | string[]): Promise<unknown>;
}

/** Redis 이력 스토어 — 멀티 노드 워커에서 이력 공유 (연구 §5.2 근거) */
export class RedisHealthHistoryStore implements HealthHistoryStore {
  private readonly client: RedisLike;
  private readonly keyPrefix: string;

  constructor(client: RedisLike, keyPrefix = 'hc:') {
    this.client = client;
    this.keyPrefix = keyPrefix;
  }

  private key(instanceId: string): string {
    return `${this.keyPrefix}${instanceId}`;
  }

  async load(instanceId: string): Promise<Array<{ ok: boolean }>> {
    const all = await this.client.hGetAll(this.key(instanceId));
    return Object.entries(all)
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([, v]) => ({ ok: v === '1' }));
  }

  async append(instanceId: string, result: { ok: boolean }): Promise<void> {
    const all = await this.client.hGetAll(this.key(instanceId));
    const seq = Object.keys(all).length;
    await this.client.hSet(this.key(instanceId), String(seq), result.ok ? '1' : '0');
  }

  async clear(instanceId: string): Promise<void> {
    await this.client.del(this.key(instanceId));
  }
}

// ─────────────────────────────────────────────
// HealthCheckWorker
// ─────────────────────────────────────────────

export interface HealthStateChange {
  instanceId: string;
  from: HealthState | null;
  to: HealthState;
  result: HealthProbeResult;
  at: Date;
}

export interface HealthCheckWorkerDeps {
  provider: RunnerProvider;
  /** 상태 판정 콜백 (기본: 내장 2-of-3). 통합 시 Stream E 엔진으로 교체 지점 */
  evaluateHealth?: EvaluateHealthFn;
  /** 이력 스토어 (기본: 인메모리). 멀티 노드는 RedisHealthHistoryStore 권장 */
  historyStore?: HealthHistoryStore;
  /** 테스트 주입용 시계 */
  now?: () => Date;
}

export interface HealthCheckWorkerOptions {
  /** 체크 주기(초) — 이벤트 설정 AttackDefenseEventConfig.checkIntervalSec, 기본 30 */
  checkIntervalSec?: number;
  /** 결정적 상태 전환 시 채점 이벤트 초안 콜백 (원장 append는 호출자 책임) */
  onScore?: (drafts: ScoringEventDraft[]) => Promise<void> | void;
  /** 모든 상태 전이(플래키 포함) 알림 콜백 — 감사/퍼블리셔 연결 지점 */
  onStateChange?: (change: HealthStateChange) => Promise<void> | void;
  /** 초안 점수 오버라이드 — 이벤트 설정(방어 점수율/페널티)에서 호출자가 계산해 주입 */
  points?: { up?: number; down?: number };
}

const DEFAULT_CHECK_INTERVAL_SEC = 30;

export class HealthCheckWorker {
  private readonly deps: Required<Pick<HealthCheckWorkerDeps, 'provider' | 'evaluateHealth' | 'historyStore' | 'now'>> &
    HealthCheckWorkerDeps;
  private eventId: string | null = null;
  private opts: HealthCheckWorkerOptions = {};
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 인스턴스별 현재 헬스 상태 (전이 감지용) */
  private readonly states = new Map<string, HealthState>();
  /** 인스턴스별 마지막 결정적 상태 (중복 이벤트 방지) */
  private readonly lastDecisive = new Map<string, 'up' | 'down'>();
  /** 인스턴스별 결정적 전이 번호 (멱등성 키 생성) */
  private readonly transitionCounters = new Map<string, number>();

  constructor(deps: HealthCheckWorkerDeps) {
    this.deps = {
      ...deps,
      evaluateHealth: deps.evaluateHealth ?? defaultEvaluateHealth,
      historyStore: deps.historyStore ?? new MemoryHealthHistoryStore(),
      now: deps.now ?? (() => new Date()),
    };
  }

  /** 이벤트 체크 시작 — 같은 eventId로 재호출 시 이전 인터벌을 교체한다. */
  start(eventId: string, opts: HealthCheckWorkerOptions = {}): void {
    this.stop();
    this.eventId = eventId;
    this.opts = opts;
    const intervalMs = (opts.checkIntervalSec ?? DEFAULT_CHECK_INTERVAL_SEC) * 1000;
    // 최초 1회 즉시 체크 (이벤트 시작 후 30초 공백 방지), 이후 주기적
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref?.();
  }

  /** 인터벌 정리 — 멱등 (중복 호출 안전). */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 인스턴스의 현재 헬스 상태 (없으면 undefined) — 호출자가 Service.status에 매핑 */
  getHealthState(instanceId: string): HealthState | undefined {
    return this.states.get(instanceId);
  }

  /** 테스트/관찰용: 주기 체크 1회 실행 (타이머 없이 직접 구동) */
  async runOnce(): Promise<void> {
    await this.tick();
  }

  private async tick(): Promise<void> {
    if (!this.eventId) return;
    let instances: InstanceHandle[];
    try {
      instances = await this.deps.provider.listInstances({
        eventId: this.eventId,
        status: ['running'],
      });
    } catch {
      return; // 프로바이더 조회 실패는 이번 틱만 건너뛴다
    }
    for (const inst of instances) {
      try {
        await this.checkInstance(inst);
      } catch {
        // 개별 인스턴스 실패가 전체 스윕을 중단시키지 않는다
      }
    }
  }

  private async checkInstance(inst: InstanceHandle): Promise<void> {
    const result = await this.deps.provider.healthCheck(inst.id);
    const history = await this.deps.historyStore.load(inst.id);
    await this.deps.historyStore.append(inst.id, { ok: result.ok });

    const evaluation = this.deps.evaluateHealth(history, result);
    const prev = this.states.get(inst.id) ?? null;

    // 상태 전이 알림 (플래키 포함 모든 전이)
    if (prev !== evaluation.state) {
      this.states.set(inst.id, evaluation.state);
      await this.opts.onStateChange?.({
        instanceId: inst.id,
        from: prev,
        to: evaluation.state,
        result,
        at: this.deps.now(),
      });
    }

    // 결정적 전환에서만 채점 이벤트 (같은 상태 반복 → 중복 없음)
    const last = this.lastDecisive.get(inst.id) ?? null;
    if (evaluation.state === 'up' && last !== 'up') {
      this.lastDecisive.set(inst.id, 'up');
      await this.emitScore(inst, 'up', result);
    } else if (evaluation.state === 'down' && last !== 'down') {
      this.lastDecisive.set(inst.id, 'down');
      await this.emitScore(inst, 'down', result);
    }
  }

  private async emitScore(
    inst: InstanceHandle,
    state: 'up' | 'down',
    result: HealthProbeResult,
  ): Promise<void> {
    if (!this.opts.onScore || !this.eventId) return;
    const n = (this.transitionCounters.get(inst.id) ?? 0) + 1;
    this.transitionCounters.set(inst.id, n);
    const points =
      state === 'up' ? (this.opts.points?.up ?? 1) : (this.opts.points?.down ?? -1);
    const draft: ScoringEventDraft = {
      eventId: this.eventId,
      teamId: inst.spec.teamId || null,
      type: state === 'up' ? 'AD_DEFENSE_POINT' : 'AD_DOWNTIME_PENALTY',
      source: 'system',
      pointsDelta: points,
      idempotencyKey: `hc:${inst.id}:${n}:${state}`,
      subject: {
        mode: 'attack_defense',
        instanceId: inst.id,
        instanceName: inst.spec.name,
        state,
        health: {
          ok: result.ok,
          ...(result.status !== undefined ? { status: result.status } : {}),
          ...(result.tcpConnected !== undefined ? { tcpConnected: result.tcpConnected } : {}),
        },
        checkIntervalSec: this.opts.checkIntervalSec ?? DEFAULT_CHECK_INTERVAL_SEC,
      },
    };
    await this.opts.onScore([draft]);
  }
}

/** 헬스체크 설정 타입 re-export — 호출자 편의 (config 기반 판정 콜백 작성용) */
export type { HealthCheckConfig };