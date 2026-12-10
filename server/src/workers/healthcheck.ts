/**
 * HealthCheckWorker — 이벤트별 주기 헬스체크 워커 (FR-A2/A10).
 *
 * 설계 원칙:
 * - 상태 판정은 주입 가능한 `evaluateHealth(history, result)` 콜백이 담당하며,
 *   기본값은 engines/attackdefense.ts의 순수 상태 머신(evaluateHealthCheck,
 *   K-of-N 2-of-3)에 위임한다 (H5 — K-of-N 이중 구현 제거). 판정기 교체는
 *   콜백 주입 지점으로 여전히 가능하다.
 * - 채점 이벤트는 `onScore(drafts)` 콜백으로 방출한다. 영속화(원장 append)와
 *   실시간 퍼블리시는 호출자(Stream A 통합 계층)가 ledgerAppend/publisher를
 *   주입한 콜백으로 처리한다 — 워커는 부수효과 없는 판정+초안 생성에만 집중.
 * - 멱등성: 결정적 상태 전환에서만 이벤트를 방출하고, 초안에 결정적
 *   멱등성 키(`hc:{instanceId}:{n}:{state}`)를 부여한다. 같은 상태 반복은
 *   중복 이벤트를 만들지 않는다 (원장 중복 키 방지, data-model §3.2).
 *   `scoreEveryTick: true`이면 매 결정적 틱마다 방출한다 (FR-A2 틱 기반
 *   누적 채점) — 이 경우 중복 차지는 호출자(영속화 계층)의 틱 정렬 멱등 키
 *   (`ad_def:{serviceId}:{tickTs}`)가 담당한다.
 *
 * 인스턴스 상태 갱신: 워커는 인스턴스별 헬스 상태(up/down/flaky_*)를 내부
 * 추적하고 `getHealthState()`로 노출한다. Service.status 같은 도메인 상태와의
 * 매핑(예: down → 'unhealthy')은 호출자 계층의 책임이다.
 */
import type { HealthCheckConfig } from '@flagstorm/shared';
import type { ScoringEventDraft } from '../ledger/types.js';
import { evaluateHealthCheck } from '../engines/attackdefense.js';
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

/** 결정적 판정에 필요한 연속 동일 결과 수 K (기본 2, FR-A10) — 엔진 상수와 동일 값 */
export const HEALTH_CHECK_DEFAULT_K = 2;
/** 방향성 판정(성공/실패 우세) 참조 창 크기 N (기본 3, "2-of-3") — 엔진 상수와 동일 값 */
export const HEALTH_CHECK_DEFAULT_N = 3;

/**
 * 기본 K-of-N(2-of-3) 상태 판정기 — engines/attackdefense.ts evaluateHealthCheck에
 * 위임한다 (H5 — 이중 구현 제거). 시맨틱:
 * - 성공 스텔러트 ≥ K → 'up', 실패 스텔러트 ≥ K → 'down'
 * - 그 외: 최근 N 창의 우세 방향 → 'flaky_up'/'flaky_down'
 */
export function defaultEvaluateHealth(
  history: Array<{ ok: boolean }>,
  result: HealthProbeResult,
): HealthEvaluation {
  const evaluation = evaluateHealthCheck({ type: 'http' }, result, history);
  return {
    state: evaluation.state,
    consecutiveOk: evaluation.consecutiveOk,
    consecutiveFail: evaluation.consecutiveFail,
  };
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
 * 선택 메서드(L3 수정): `incr` — 원자 카운터(시퀀스), `hDel` — 필드 트림.
 * 미지원 시 해시 길이 기반 시퀀스 + 무트림으로 폴백(단일 노드 가정, 기존 동작).
 */
export interface RedisLike {
  hSet(key: string, field: string | number, value: string | number): Promise<unknown>;
  hGetAll(key: string): Promise<Record<string, string>>;
  del(key: string | string[]): Promise<unknown>;
  /** 원자 카운터 — 동시 multi-node append의 읽기-수정-쓰기 충돌 방지 (L3) */
  incr?(key: string): Promise<number>;
  /** 해시 필드 삭제 — 이력 창 트림용 (L3) */
  hDel?(key: string, ...fields: Array<string | number>): Promise<unknown>;
}

/**
 * Redis 이력 스토어 — 멀티 노드 워커에서 이력 공유 (연구 §5.2 근거).
 * L3 수정: 시퀀스를 INCR 원자 카운터(`hc:{id}:seq`)로 발급해 동시 append
 * 충돌(seq last-write-wins)을 제거하고, HISTORY_CAP 초과 시 가장 오래된
 * 필드를 HDEL로 트림한다(무한 성장 방지 — MemoryHealthHistoryStore와 동일 캡).
 */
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
    const key = this.key(instanceId);
    let seq: number;
    if (this.client.incr) {
      // INCR 기반 시퀀스 — 동시 append에도 고유 순번 보장 (L3 경합 수정)
      seq = await this.client.incr(`${key}:seq`);
    } else {
      // 폴백: 해시 길이 기반 시퀀스 (기존 동작, 단일 노드 가정)
      const all = await this.client.hGetAll(key);
      seq = Object.keys(all).length;
    }
    await this.client.hSet(key, String(seq), result.ok ? '1' : '0');
    // 트림 — HISTORY_CAP 초과 시 가장 오래된 필드 삭제 (무한 성장 방지, L3)
    if (this.client.hDel) {
      const all = await this.client.hGetAll(key);
      const fields = Object.keys(all)
        .map(Number)
        .filter((n) => Number.isFinite(n))
        .sort((a, b) => a - b);
      if (fields.length > HISTORY_CAP) {
        await this.client.hDel(
          key,
          ...fields.slice(0, fields.length - HISTORY_CAP),
        );
      }
    }
  }

  async clear(instanceId: string): Promise<void> {
    const key = this.key(instanceId);
    // 시퀀스 카운터 키까지 함께 삭제 (재시작 시 시퀀스 재사용 방지)
    await this.client.del([key, `${key}:seq`]);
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

/**
 * 헬스체크 → 규칙 엔진 트리거 정보 (M4 T7, §3.5.5).
 * 결정적 전환(up↔down)에서만 방출된다:
 * - 'up'   → trigger 'service_check_ok'
 * - 'down' → trigger 'service_check_fail'
 * 소비 계층(예: workers/index.ts createHealthRuleTriggerHandler)이 이 정보를
 * RuleTriggerContext subject로 변환해 규칙을 평가한다. 멱등성: uniqueRef는
 * `{instanceId}:{state}:{at}`에서 결정적으로 파생된다 (재시도 시 원장 dedup).
 */
export interface HealthRuleTriggerInfo {
  name: 'service_check_ok' | 'service_check_fail';
  instanceId: string;
  instanceName: string;
  /** 결정적 상태 ('up' → service_check_ok, 'down' → service_check_fail) */
  state: 'up' | 'down';
  /** 인스턴스 소유 팀 (없으면 null — 규칙은 팀 조건 없이 평가 가능) */
  teamId: string | null;
  /** 헬스 프로브 원본 결과 (규칙 조건 category/points/tag와 독립 — subject로 전달) */
  health: {
    ok: boolean;
    status?: number;
    tcpConnected?: boolean;
  };
  /** 전이 판정 시각 (결정적 멱등 키의 시간 성분) */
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
  /**
   * 오류 보고 콜백 (L4) — 프로바이더 조회(list) 또는 개별 인스턴스 체크(check)
   * 실패 시 호출된다. 미지정 시 오류는 삼켜진다(fail-open) — 지속적 프로바이더
   * 실패의 가시성이 사라지므로 운영 와이어링에서는 onError 보고를 권장한다.
   */
  onError?: (
    err: unknown,
    context: { phase: 'list' | 'check'; instanceId?: string },
  ) => void;
}

export interface HealthCheckWorkerOptions {
  /** 체크 주기(초) — 이벤트 설정 AttackDefenseEventConfig.checkIntervalSec, 기본 30 */
  checkIntervalSec?: number;
  /** 결정적 상태 전환 시 채점 이벤트 초안 콜백 (원장 append는 호출자 책임) */
  onScore?: (drafts: ScoringEventDraft[]) => Promise<void> | void;
  /**
   * 매 체크 틱마다 onScore 방출 (FR-A2 틱 기반 누적 채점) — 결정적 상태
   * (up/down)인 모든 틱에서 초안을 방출한다. 호출자(영속화 계층)는 엔진의
   * 틱 정렬 멱등 키(`ad_def:{serviceId}:{tickTs}`)로 같은 틱 창 중복을
   * 차단하므로 초안 키가 틱마다 달라도 원장 중복 지급은 없다.
   * 기본 false — 결정적 전환당 1회 (기존 동작, 하위 호환).
   */
  scoreEveryTick?: boolean;
  /**
   * 한 틱의 전체 인스턴스 초안을 모아 onScore를 1회 방출한다 (기본 false —
   * 인스턴스당 호출). 대규모 이벤트에서 onScore 콜백 수(=영속화 append/
   * 리더보드 발행 횟수)를 틱당 인스턴스 수 → 1로 줄인다 (NFR-1 배칭).
   * 멱등성 키는 초안별로 동일하므로 방출 방식과 무관하게 원장 dedup은 유지된다.
   */
  batchPerTick?: boolean;
  /** 모든 상태 전이(플래키 포함) 알림 콜백 — 감사/퍼블리셔 연결 지점 */
  onStateChange?: (change: HealthStateChange) => Promise<void> | void;
  /**
   * 결정적 전환 시 규칙 트리거 콜백 (M4 T7, §3.5.5) — 'service_check_ok'(up)/
   * 'service_check_fail'(down). 규칙 평가/영속화는 호출자 계층이 수행한다.
   * 미지정 시 규칙 트리거 미발동 (하위 호환).
   */
  onRuleTrigger?: (info: HealthRuleTriggerInfo) => Promise<void> | void;
  /** 초안 점수 오버라이드 — 이벤트 설정(방어 점수율/페널티)에서 호출자가 계산해 주입 */
  points?: { up?: number; down?: number };
}

const DEFAULT_CHECK_INTERVAL_SEC = 30;

/** 틱당 병렬 체크 인스턴스 동시성 상한 (H-2) — 프로바이더 부하와 처리량의 균형 */
const HEALTH_CHECK_CONCURRENCY = 25;

export class HealthCheckWorker {
  private readonly deps: Required<Pick<HealthCheckWorkerDeps, 'provider' | 'evaluateHealth' | 'historyStore' | 'now'>> &
    HealthCheckWorkerDeps;
  private eventId: string | null = null;
  private opts: HealthCheckWorkerOptions = {};
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 재진입 가드 (H-2) — 이전 틱 실행 중 여부 */
  private ticking = false;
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
    // 수동 구동은 재진입 가드 없이 직접 실행한다 (호출당 정확 1회 체크
    // 계약 — start의 즉시 틱과 겹쳐도 수동 틱이 새지 않는다). 인터벌
    // 틱과의 중복 체크는 가능하나 멱등 키(원장 dedup/lastDecisive)로 안전.
    await this.runTick();
  }

  private async tick(): Promise<void> {
    // 재진입 가드 (H-2): 이전 틱이 아직 실행 중이면 이번 틱을 건너뛴다 —
    // 프로바이더가 느린 경우 setInterval 틱이 겹쳐 중복 체크/중복 채점 경로가
    // 동시에 실행되는 것을 막는다.
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.runTick();
    } finally {
      this.ticking = false;
    }
  }

  /** 틱 1회의 본체 — 인스턴스 목록 조회 + 개별 체크 + (배칭 시) 초안 방출 */
  private async runTick(): Promise<void> {
    const eventId = this.eventId;
    if (!eventId) return;
    let instances: InstanceHandle[];
    try {
      instances = await this.deps.provider.listInstances({
        eventId,
        status: ['running'],
      });
    } catch (err) {
      // 프로바이더 조회 실패는 이번 틱만 건너뛴다 (fail-open) — onError 보고 (L4)
      this.deps.onError?.(err, { phase: 'list' });
      return;
    }
    // batchPerTick: 이 틱의 모든 인스턴스 초안을 수집해 onScore를 1회 방출.
    // 미지정(false)이면 인스턴스당 즉시 방출 (기존 동작 — batch 미전달).
    const useBatch = this.opts.batchPerTick === true;
    const batch: ScoringEventDraft[] = [];
    // 청크 병렬 (H-2): 인스턴스당 직렬 await는 3000 인스턴스 틱 1회를 수 분으로
    // 만든다 — 동시성 상한을 둔 병렬로 체크한다. 인스턴스 체크는 상호 독립이라
    // 청크 내 순서는 무관하다. 개별 실패는 onError로 보고되고 스윕을 계속한다.
    for (let i = 0; i < instances.length; i += HEALTH_CHECK_CONCURRENCY) {
      const chunk = instances.slice(i, i + HEALTH_CHECK_CONCURRENCY);
      await Promise.all(
        chunk.map((inst) =>
          this.checkInstance(inst, useBatch ? batch : undefined).catch((err) => {
            this.deps.onError?.(err, { phase: 'check', instanceId: inst.id });
          }),
        ),
      );
    }
    if (useBatch && batch.length > 0) {
      await this.opts.onScore?.(batch);
    }
  }

  private async checkInstance(
    inst: InstanceHandle,
    batch?: ScoringEventDraft[],
  ): Promise<void> {
    const result = await this.deps.provider.healthCheck(inst.id);
    // H-3: 프로브 실행 불가(데몬 호출 실패 등)는 서비스 unhealthy로 취급하지
    // 않는다 — 이력 append/상태 전이/채점/규칙 트리거를 건너뛴다. 데몬 장애가
    // 팀 실수로 채점되는 것(fail-open 누수)을 차단하고, onError로 보고한다.
    if (result.unavailable) {
      this.deps.onError?.(
        new Error(`health probe unavailable for instance ${inst.id}`),
        { phase: 'check', instanceId: inst.id },
      );
      return;
    }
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

    // 결정적 전환 감지 (같은 상태 반복 → 전이 아님)
    const last = this.lastDecisive.get(inst.id) ?? null;
    const decisiveUp = evaluation.state === 'up';
    const decisiveDown = evaluation.state === 'down';
    const transitionedUp = decisiveUp && last !== 'up';
    const transitionedDown = decisiveDown && last !== 'down';

    // 규칙 트리거 (M4 T7) — 결정적 **전이**에서만 방출 (기존 시맨틱 유지)
    if (transitionedUp) {
      this.lastDecisive.set(inst.id, 'up');
      await this.emitRuleTrigger(inst, 'service_check_ok', 'up', result);
    } else if (transitionedDown) {
      this.lastDecisive.set(inst.id, 'down');
      await this.emitRuleTrigger(inst, 'service_check_fail', 'down', result);
    }

    // 채점 초안 방출 — scoreEveryTick이면 매 결정적 틱(FR-A2 누적),
    // 기본은 결정적 전환만 (기존 동작). batchPerTick이면 초안을 배치가
    // 수집하고 tick 종료 후 onScore를 1회 호출한다.
    if (this.opts.scoreEveryTick) {
      if (decisiveUp) await this.emitScore(inst, 'up', result, batch);
      else if (decisiveDown) await this.emitScore(inst, 'down', result, batch);
    } else {
      if (transitionedUp) await this.emitScore(inst, 'up', result, batch);
      else if (transitionedDown) await this.emitScore(inst, 'down', result, batch);
    }
  }

  private async emitScore(
    inst: InstanceHandle,
    state: 'up' | 'down',
    result: HealthProbeResult,
    batch?: ScoringEventDraft[],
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
    if (batch) {
      // batchPerTick: 즉시 호출하지 않고 틱 배치가 수집한다 (tick 종료 후 1회 방출)
      batch.push(draft);
      return;
    }
    await this.opts.onScore([draft]);
  }

  /** 결정적 전환 → 규칙 트리거 발동 (M4 T7 — 소비자는 onRuleTrigger로 주입) */
  private async emitRuleTrigger(
    inst: InstanceHandle,
    name: 'service_check_ok' | 'service_check_fail',
    state: 'up' | 'down',
    result: HealthProbeResult,
  ): Promise<void> {
    if (!this.opts.onRuleTrigger) return;
    await this.opts.onRuleTrigger({
      name,
      instanceId: inst.id,
      instanceName: inst.spec.name,
      state,
      teamId: inst.spec.teamId || null,
      health: {
        ok: result.ok,
        ...(result.status !== undefined ? { status: result.status } : {}),
        ...(result.tcpConnected !== undefined ? { tcpConnected: result.tcpConnected } : {}),
      },
      at: this.deps.now(),
    });
  }
}

/** 헬스체크 설정 타입 re-export — 호출자 편의 (config 기반 판정 콜백 작성용) */
export type { HealthCheckConfig };