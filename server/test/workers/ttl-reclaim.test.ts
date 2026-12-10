/**
 * TtlReclaimWorker 단위 테스트 — 가짜 타이머 + 피그 프로바이더 + 인메모리 스토어.
 * 검증: idleStopMin 초과 정지, destroyHr 초과 폐기, 콜백 방출, 정지 멱등성.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderKind } from '@flagstorm/shared';
import {
  InstanceManager,
  MemoryInstanceStore,
  type InstanceHandle,
  type InstanceSpec,
  type RunnerProvider,
  type TtlTransition,
} from '../../src/providers/index.js';
import { TtlReclaimWorker } from '../../src/workers/ttl-reclaim.js';

class RecordingProvider implements RunnerProvider {
  kind: ProviderKind = 'local';
  stopCalls: string[] = [];
  destroyCalls: string[] = [];

  async createInstance(spec: InstanceSpec): Promise<InstanceHandle> {
    const now = new Date();
    return { id: `rec-${Math.random().toString(36).slice(2, 8)}`, spec, status: 'running', createdAt: now, lastAccessedAt: now };
  }
  async getInstance(): Promise<InstanceHandle | null> {
    return null;
  }
  async listInstances(): Promise<InstanceHandle[]> {
    return [];
  }
  async healthCheck() {
    return { ok: true };
  }
  async restartInstance(id: string): Promise<InstanceHandle> {
    const now = new Date();
    return { id, spec: { eventId: '', teamId: '', kind: 'ad_service', name: id }, status: 'running', createdAt: now, lastAccessedAt: now };
  }
  async stopInstance(id: string): Promise<InstanceHandle> {
    this.stopCalls.push(id);
    const now = new Date();
    return { id, spec: { eventId: '', teamId: '', kind: 'ad_service', name: id }, status: 'stopped', createdAt: now, lastAccessedAt: now };
  }
  async destroyInstance(id: string): Promise<void> {
    this.destroyCalls.push(id);
  }
  async touchInstance(): Promise<void> {}
}

const EV = 'ev-ttl';
const TEAM = 'team-ttl';

describe('TtlReclaimWorker', () => {
  let clock: Date;
  let provider: RecordingProvider;
  let store: MemoryInstanceStore;
  let manager: InstanceManager;

  beforeEach(() => {
    vi.useFakeTimers();
    clock = new Date('2026-01-01T00:00:00Z');
    provider = new RecordingProvider();
    store = new MemoryInstanceStore();
    manager = new InstanceManager(provider, store, { now: () => clock });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function seedRow(status: 'running' | 'stopped', lastAccessedOffsetMs: number) {
    return store.insert({
      id: `row-${Math.random().toString(36).slice(2, 8)}`,
      eventId: EV,
      teamId: TEAM,
      provider: 'local',
      providerRef: `ref-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'ad_service',
      refId: null,
      status,
      lastAccessedAt: new Date(clock.getTime() - lastAccessedOffsetMs),
      createdAt: clock,
      destroyedAt: null,
    });
  }

  it('기본 스윕 주기(60초)로 idleStopMin 초과 인스턴스를 정지시킨다', async () => {
    const row = await seedRow('running', 31 * 60_000); // 31분 아이들
    const transitions: TtlTransition[] = [];
    const worker = new TtlReclaimWorker({
      now: () => clock,
      onStateChange: (t) => {
        transitions.push(t);
      },
    });

    worker.start(provider, manager, { ttl: { idleStopMin: 30, destroyHr: 4 } });
    await vi.advanceTimersByTimeAsync(60_000); // 첫 스윕

    expect(provider.stopCalls).toHaveLength(1);
    const updated = await store.get(row.id);
    expect(updated?.status).toBe('stopped');
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({ instanceId: row.id, from: 'running', to: 'stopped', reason: 'idle_stop' });
    worker.stop();
  });

  it('destroyHr 초과 정지 인스턴스를 폐기하고 destroyedAt을 기록한다', async () => {
    const row = await seedRow('stopped', 5 * 3_600_000); // 5시간 아이들
    const transitions: TtlTransition[] = [];
    const worker = new TtlReclaimWorker({
      now: () => clock,
      onStateChange: (t) => transitions.push(t),
    });

    worker.start(provider, manager, { ttl: { idleStopMin: 30, destroyHr: 4 } });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(provider.destroyCalls).toHaveLength(1);
    const updated = await store.get(row.id);
    expect(updated?.status).toBe('destroyed');
    expect(updated?.destroyedAt).toEqual(clock);
    expect(transitions[0]).toMatchObject({ from: 'stopped', to: 'destroyed', reason: 'idle_destroy' });
    worker.stop();
  });

  it('임계값 미만 아이들 인스턴스는 전이 없음', async () => {
    await seedRow('running', 10 * 60_000); // 10분 < 30분
    const worker = new TtlReclaimWorker({ now: () => clock });
    worker.start(provider, manager, { ttl: { idleStopMin: 30, destroyHr: 4 } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.stopCalls).toHaveLength(0);
    expect(provider.destroyCalls).toHaveLength(0);
    worker.stop();
  });

  it('커스텀 스윕 주기와 TTL 오버라이드가 적용된다', async () => {
    const row = await seedRow('running', 11 * 60_000); // 11분 아이들
    const worker = new TtlReclaimWorker({ now: () => clock });
    worker.start(provider, manager, { sweepIntervalSec: 30, ttl: { idleStopMin: 10, destroyHr: 1 } });

    await vi.advanceTimersByTimeAsync(30_000); // 30초 주기로 정지
    const updated = await store.get(row.id);
    expect(updated?.status).toBe('stopped');
    expect(worker.getTtl()).toEqual({ idleStopMin: 10, destroyHr: 1 });

    // 두 번째 스윕: 정지 상태 11분 < 1시간 → 폐기 없음
    await vi.advanceTimersByTimeAsync(30_000);
    expect(provider.destroyCalls).toHaveLength(0);
    worker.stop();
  });

  it('stop 후 스윕이 중단되고 stop은 멱등이다', async () => {
    await seedRow('running', 31 * 60_000);
    const worker = new TtlReclaimWorker({ now: () => clock });
    worker.start(provider, manager, { ttl: { idleStopMin: 30, destroyHr: 4 } });

    await vi.advanceTimersByTimeAsync(60_000);
    const stopsAfterFirst = provider.stopCalls.length;
    worker.stop();
    worker.stop(); // 멱등
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(provider.stopCalls).toHaveLength(stopsAfterFirst);
  });

  it('runOnce는 타이머 대기 없이 수동 스윕을 수행하고 멱등이다', async () => {
    const row = await seedRow('running', 31 * 60_000);
    const worker = new TtlReclaimWorker({ now: () => clock });
    worker.start(provider, manager, { sweepIntervalSec: 3600, ttl: { idleStopMin: 30, destroyHr: 4 } });

    const transitions = await worker.runOnce();
    expect(transitions).toHaveLength(1);
    expect((await store.get(row.id))?.status).toBe('stopped');

    const again = await worker.runOnce();
    expect(again).toHaveLength(0); // 이미 정지, destroyHr 미만 → 전이 없음
    worker.stop();
  });

  it('스윕 실패는 onError(phase=sweep)로 보고되고 워커는 생존한다 (L4)', async () => {
    // 스토어가 모두 실패하는 매니저 — reapIdle 예외가 스윕을 죽이지 않아야 한다
    const failingManager = new InstanceManager(
      provider,
      {
        insert: async () => {
          throw new Error('db down');
        },
        update: async () => {
          throw new Error('db down');
        },
        get: async () => {
          throw new Error('db down');
        },
        list: async () => {
          throw new Error('db down');
        },
      },
      { now: () => clock },
    );
    const errors: string[] = [];
    const worker = new TtlReclaimWorker({
      now: () => clock,
      onError: (_err, ctx) => errors.push(ctx.phase),
    });
    worker.start(provider, failingManager);

    await vi.advanceTimersByTimeAsync(120_000); // 스윕 2회 — 둘 다 실패 보고
    expect(errors).toEqual(['sweep', 'sweep']);
    worker.stop();
  });

  it('상태 전이 콜백 실패는 onError(phase=state_change)로 보고되고 스윕은 계속된다 (L4)', async () => {
    await seedRow('running', 31 * 60_000);
    const errors: Array<{ phase: string; instanceId?: string }> = [];
    const worker = new TtlReclaimWorker({
      now: () => clock,
      onStateChange: async () => {
        throw new Error('audit insert failed');
      },
      onError: (_err, ctx) =>
        errors.push({ phase: ctx.phase, instanceId: ctx.instanceId }),
    });
    worker.start(provider, manager);

    await vi.advanceTimersByTimeAsync(60_000);
    // 콜백이 실패해도 전이는 발생하고(인스턴스 정지), 오류는 보고된다
    expect(provider.stopCalls).toHaveLength(1);
    expect(errors.some((e) => e.phase === 'state_change')).toBe(true);
    worker.stop();
  });
});