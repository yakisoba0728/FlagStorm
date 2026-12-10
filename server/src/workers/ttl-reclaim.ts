/**
 * TtlReclaimWorker — 아이들 인스턴스 TTL 회수 스케줄러 (FR-A7, FR-C2).
 *
 * 회수 로직 자체는 InstanceManager.reapIdle에 있다(프로바이더 무관):
 * - running && 아이들 > idleStopMin → 정지 (기본 30분)
 * - stopped && 아이들 > destroyHr  → 폐기 (기본 4시간, 행 status 'destroyed')
 * 이 워커는 주기적 스윕(기본 60초)과 상태 전이 콜백(감사/퍼블리셔)만 담당한다.
 *
 * 테스트: 가짜 타이머 + 프로바이더 피그 + 인메모리 스토리로 검증된다.
 */
import type { RunnerProvider } from '../providers/types.js';
import {
  DEFAULT_INSTANCE_TTL,
  type InstanceManager,
  type InstanceTtlConfig,
  type TtlTransition,
} from '../providers/index.js';

export interface TtlReclaimWorkerDeps {
  /** 감사/퍼블리션 콜백 — 전이마다 호출 (원장/감사 기록은 호출자 책임) */
  onStateChange?: (transition: TtlTransition) => Promise<void> | void;
  /** 테스트 주입용 시계 */
  now?: () => Date;
  /**
   * 오류 보고 콜백 (L4 규약, HealthCheckWorker.onError와 동일) — 스윕 실패나
   * 상태 전이 콜백 실패 시 호출된다. 미지정 시 오류는 삼켜진다(fail-open).
   */
  onError?: (
    err: unknown,
    context: { phase: 'sweep' | 'state_change'; instanceId?: string },
  ) => void;
}

export interface TtlReclaimStartOptions {
  /** 스윕 주기(초), 기본 60 (연구 §4.2 sweeper 규약) */
  sweepIntervalSec?: number;
  /** 이벤트별 TTL 오버라이드 (기본: attackDefense.instanceTtl과 동일한 30분/4시간) */
  ttl?: Partial<InstanceTtlConfig>;
}

const DEFAULT_SWEEP_INTERVAL_SEC = 60;

export class TtlReclaimWorker {
  private readonly deps: TtlReclaimWorkerDeps;
  private timer: ReturnType<typeof setInterval> | null = null;
  private provider: RunnerProvider | null = null;
  private manager: InstanceManager | null = null;
  private ttl: InstanceTtlConfig = DEFAULT_INSTANCE_TTL;

  constructor(deps: TtlReclaimWorkerDeps = {}) {
    this.deps = deps;
  }

  /**
   * 회수 스윕 시작. 프로바이더와 매니저를 주입받는다 (매니저가 실제 회수를
   * 수행하며, 프로바이더는 매니저 미보유 시 폴백 경로에 사용된다).
   */
  start(
    provider: RunnerProvider,
    instanceManager: InstanceManager,
    opts: TtlReclaimStartOptions = {},
  ): void {
    this.stop();
    this.provider = provider;
    this.manager = instanceManager;
    this.ttl = { ...DEFAULT_INSTANCE_TTL, ...opts.ttl };
    const intervalMs = (opts.sweepIntervalSec ?? DEFAULT_SWEEP_INTERVAL_SEC) * 1000;
    this.timer = setInterval(() => {
      void this.sweep();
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

  /** 테스트/관찰용: 스윕 1회 수동 실행 */
  async runOnce(): Promise<TtlTransition[]> {
    return this.sweep();
  }

  private async sweep(): Promise<TtlTransition[]> {
    if (!this.manager) return [];
    const at = this.deps.now ? this.deps.now() : new Date();
    let transitions: TtlTransition[] = [];
    try {
      transitions = await this.manager.reapIdle(this.ttl, at);
    } catch (err) {
      // 스윕 실패는 다음 주기에서 재시도 — onError로 보고 (L4)
      this.deps.onError?.(err, { phase: 'sweep' });
      return [];
    }
    for (const t of transitions) {
      try {
        await this.deps.onStateChange?.(t);
      } catch (err) {
        // 콜백 실패가 스윕 전체를 중단시키지 않는다 — onError로 보고 (L4)
        this.deps.onError?.(err, { phase: 'state_change', instanceId: t.instanceId });
      }
    }
    return transitions;
  }

  /** 현재 적용 TTL (관찰용) */
  getTtl(): InstanceTtlConfig {
    return { ...this.ttl };
  }

  /** 등록된 프로바이더 (관찰용) */
  getProvider(): RunnerProvider | null {
    return this.provider;
  }
}