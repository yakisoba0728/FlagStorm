/**
 * createWorkers 레지스트리 테스트 — 이벤트별 워커 등록/교체/정리 wiring 검증.
 * 실제 프로바이더는 피그를 사용 (타이머는 가짜).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderKind } from '@flagstorm/shared';
import {
  createWorkers,
  type HealthStateChange,
} from '../../src/workers/index.js';
import {
  MemoryInstanceStore,
  type InstanceHandle,
  type InstanceSpec,
  type RunnerProvider,
} from '../../src/providers/index.js';
import type { ScoringEventDraft } from '../../src/ledger/types.js';

class NoopProvider implements RunnerProvider {
  kind: ProviderKind = 'local';
  async createInstance(spec: InstanceSpec): Promise<InstanceHandle> {
    const now = new Date();
    return { id: 'noop-1', spec, status: 'running', createdAt: now, lastAccessedAt: now };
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
    const now = new Date();
    return { id, spec: { eventId: '', teamId: '', kind: 'ad_service', name: id }, status: 'stopped', createdAt: now, lastAccessedAt: now };
  }
  async destroyInstance(): Promise<void> {}
  async touchInstance(): Promise<void> {}
}

describe('createWorkers 레지스트리', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('startEvent가 헬스+TTL 워커를 등록하고 stopAll이 전체 정리한다', async () => {
    const provider = new NoopProvider();
    const store = new MemoryInstanceStore();
    const registry = createWorkers({ provider, store, now: () => new Date('2026-01-01T00:00:00Z') });

    const scored: ScoringEventDraft[] = [];
    const healthChanges: HealthStateChange[] = [];
    registry.startEvent('ev-1', {
      checkIntervalSec: 1,
      onScore: async (drafts) => {
        scored.push(...drafts);
      },
      onHealthStateChange: (c) => {
        healthChanges.push(c);
      },
    });
    registry.startEvent('ev-2', { checkIntervalSec: 5 });

    expect(registry.eventIds().sort()).toEqual(['ev-1', 'ev-2']);
    expect(registry.get('ev-1')?.healthWorker).toBeDefined();
    expect(registry.get('ev-1')?.ttlWorker).toBeDefined();
    expect(registry.get('ev-1')?.instanceManager).toBeDefined();

    // ev-1 헬스 워커가 틱 돈다 (프로바이더가 인스턴스 0개 → 이벤트 없음, 예외 없이 생존)
    await vi.advanceTimersByTimeAsync(3000);
    expect(scored).toHaveLength(0);
    expect(healthChanges).toHaveLength(0);

    registry.stopAll();
    expect(registry.eventIds()).toEqual([]);
    // 정지 후 추가 시간 경과 → 아무 콜백도 없음 ( 멱등 )
    await vi.advanceTimersByTimeAsync(10_000);
    expect(scored).toHaveLength(0);
  });

  it('같은 eventId 재시작은 이전 워커를 교체한다', async () => {
    const provider = new NoopProvider();
    const registry = createWorkers({ provider });
    const first = registry.startEvent('ev-x', { checkIntervalSec: 1 });
    const second = registry.startEvent('ev-x', { checkIntervalSec: 2 });
    expect(second).not.toBe(first);
    expect(registry.eventIds()).toEqual(['ev-x']);
    registry.stopAll();
  });

  it('커스텀 스토어가 양쪽 워커에 공유된다', async () => {
    const provider = new NoopProvider();
    const store = new MemoryInstanceStore();
    const registry = createWorkers({ provider, store });
    const entry = registry.startEvent('ev-shared', {
      checkIntervalSec: 1,
      instanceTtl: { idleStopMin: 5, destroyHr: 1 },
      sweepIntervalSec: 60,
    });
    // 매니저가 공유 스토어를 사용 — 행을 심고 수동 스윕.
    // 워커 시계는 주입 없는 실제 현재 시각 — 픽사도 상대 시각(2시간 전)으로
    // 심어 실행 날짜와 무관하게 idleStopMin(5분) 초과를 보장한다.
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
    await store.insert({
      id: 'shared-row',
      eventId: 'ev-shared',
      teamId: 'team-1',
      provider: 'local',
      providerRef: 'p-1',
      kind: 'ad_service',
      refId: null,
      status: 'running',
      lastAccessedAt: twoHoursAgo,
      createdAt: twoHoursAgo,
      destroyedAt: null,
    });
    const transitions = await entry.ttlWorker.runOnce();
    // 실행 중 + 아이들 2시간 > idleStopMin(5분) → running→stopped 1건
    // (destroyHr는 stopped 상태에만 적용되는 2단계 전이)
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.reason).toBe('idle_stop');
    registry.stopAll();
  });
});