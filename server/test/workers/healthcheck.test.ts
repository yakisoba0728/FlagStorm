/**
 * HealthCheckWorker 단위 테스트 — 가짜 타이머 + 피그 프로바이더.
 * 검증: K-of-N(2-of-3) 결정적 판정, 상태 전환 시 채점 초안 방출, 멱등성
 * (같은 상태 → 중복 이벤트 없음), 커스텀 evaluateHealth 주입, stop 멱등성.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstanceKind, ProviderKind } from '@flagstorm/shared';
import {
  HealthCheckWorker,
  MemoryHealthHistoryStore,
  RedisHealthHistoryStore,
  defaultEvaluateHealth,
} from '../../src/workers/healthcheck.js';
import type { HealthProbeResult, InstanceHandle, InstanceSpec, RunnerProvider } from '../../src/providers/types.js';
import type { ScoringEventDraft } from '../../src/ledger/types.js';

// ── 피그 프로바이더: 스크립트된 헬스 결과를 순서대로 반환 ──

class ScriptedProvider implements RunnerProvider {
  kind: ProviderKind = 'docker';
  healthCheckCalls = 0;
  private readonly results: boolean[];
  private idx = 0;

  constructor(results: boolean[]) {
    this.results = results;
  }

  async listInstances(): Promise<InstanceHandle[]> {
    const now = new Date();
    const spec: InstanceSpec = {
      eventId: 'ev-hc',
      teamId: 'team-hc',
      kind: 'ad_service' as InstanceKind,
      name: 'web',
    };
    return [{ id: 'inst-1', spec, status: 'running', createdAt: now, lastAccessedAt: now }];
  }

  async healthCheck(): Promise<HealthProbeResult> {
    this.healthCheckCalls++;
    const ok = this.results[Math.min(this.idx++, this.results.length - 1)]!;
    return ok ? { ok: true, status: 200 } : { ok: false };
  }

  async createInstance(): Promise<InstanceHandle> {
    throw new Error('unused');
  }
  async getInstance(): Promise<InstanceHandle | null> {
    return null;
  }
  async restartInstance(): Promise<InstanceHandle> {
    throw new Error('unused');
  }
  async destroyInstance(): Promise<void> {}
  async touchInstance(): Promise<void> {}
}

const EV = 'ev-hc';

function collectDrafts() {
  const drafts: ScoringEventDraft[] = [];
  return {
    drafts,
    onScore: async (batch: ScoringEventDraft[]) => {
      drafts.push(...batch);
    },
  };
}

describe('HealthCheckWorker (K-of-N 2-of-3)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('성공 2연속 → 결정적 up, 초안 1회 (AD_DEFENSE_POINT)', async () => {
    const provider = new ScriptedProvider([true, true, true]);
    const worker = new HealthCheckWorker({ provider });
    const { drafts, onScore } = collectDrafts();
    worker.start(EV, { checkIntervalSec: 1, onScore });

    await vi.advanceTimersByTimeAsync(3000); // 즉시틱 + 3주기
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      eventId: EV,
      teamId: 'team-hc',
      type: 'AD_DEFENSE_POINT',
      source: 'system',
      pointsDelta: 1,
      idempotencyKey: 'hc:inst-1:1:up',
    });
    expect(worker.getHealthState('inst-1')).toBe('up');
    worker.stop();
  });

  it('실패 2연속 → 결정적 down (AD_DOWNTIME_PENALTY, 음수 delta)', async () => {
    const provider = new ScriptedProvider([false, false, false]);
    const worker = new HealthCheckWorker({ provider });
    const { drafts, onScore } = collectDrafts();
    worker.start(EV, { checkIntervalSec: 1, onScore });

    await vi.advanceTimersByTimeAsync(3000);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      type: 'AD_DOWNTIME_PENALTY',
      pointsDelta: -1,
      idempotencyKey: 'hc:inst-1:1:down',
    });
    expect(worker.getHealthState('inst-1')).toBe('down');
    worker.stop();
  });

  it('멱등성: 같은 결정적 상태 반복 → 중복 이벤트 없음', async () => {
    const provider = new ScriptedProvider([true, true, true, true, true]);
    const worker = new HealthCheckWorker({ provider });
    const { drafts, onScore } = collectDrafts();
    worker.start(EV, { checkIntervalSec: 1, onScore });

    await vi.advanceTimersByTimeAsync(5000);
    expect(drafts).toHaveLength(1); // up 1회만
    expect(provider.healthCheckCalls).toBeGreaterThanOrEqual(5); // 체크는 계속됨
    worker.stop();
  });

  it('플래키(교대 성공/실패)는 결정적 이벤트 없음, 상태 전이는 알림', async () => {
    // 즉시틱 + 5주기 = 6회 체크 — 전부 교대면 2연속이 없으므로 결정적 전환 없음
    const provider = new ScriptedProvider([true, false, true, false, true, false]);
    const worker = new HealthCheckWorker({ provider });
    const { drafts, onScore } = collectDrafts();
    const changes: string[] = [];
    worker.start(EV, {
      checkIntervalSec: 1,
      onScore,
      onStateChange: (c) => {
        changes.push(`${c.from ?? 'null'}→${c.to}`);
      },
    });

    await vi.advanceTimersByTimeAsync(5000);
    expect(drafts).toHaveLength(0); // 2연속 없으므로 결정적 전환 없음
    expect(changes.length).toBeGreaterThan(0); // 플래키 전이는 기록됨
    expect(changes[0]).toBe('null→flaky_up');
    worker.stop();
  });

  it('up→down→up 시퀀스에서 전이마다 이벤트 (고유 멱등성 키)', async () => {
    const provider = new ScriptedProvider([true, true, false, false, true, true]);
    const worker = new HealthCheckWorker({ provider });
    const { drafts, onScore } = collectDrafts();
    worker.start(EV, { checkIntervalSec: 1, onScore });

    await vi.advanceTimersByTimeAsync(6000);
    expect(drafts.map((d) => d.type)).toEqual([
      'AD_DEFENSE_POINT',
      'AD_DOWNTIME_PENALTY',
      'AD_DEFENSE_POINT',
    ]);
    expect(drafts.map((d) => d.idempotencyKey)).toEqual([
      'hc:inst-1:1:up',
      'hc:inst-1:2:down',
      'hc:inst-1:3:up',
    ]);
    worker.stop();
  });

  it('커스텀 evaluateHealth 주입: 내장 판정 대신 사용된다', async () => {
    const provider = new ScriptedProvider([false, false, false]);
    const worker = new HealthCheckWorker({
      provider,
      evaluateHealth: () => ({ state: 'up', consecutiveOk: 1, consecutiveFail: 0 }),
    });
    const { drafts, onScore } = collectDrafts();
    worker.start(EV, { checkIntervalSec: 1, onScore });

    await vi.advanceTimersByTimeAsync(1000);
    expect(drafts).toHaveLength(1); // 첫 체크에서 즉시 up
    expect(worker.getHealthState('inst-1')).toBe('up');
    worker.stop();
  });

  it('점수 오버라이드: points 옵션이 초안 delta에 반영된다', async () => {
    const provider = new ScriptedProvider([true, true]);
    const worker = new HealthCheckWorker({ provider });
    const { drafts, onScore } = collectDrafts();
    worker.start(EV, { checkIntervalSec: 1, onScore, points: { up: 5, down: -3 } });

    await vi.advanceTimersByTimeAsync(2000);
    expect(drafts[0]?.pointsDelta).toBe(5);
    worker.stop();
  });

  it('stop은 멱등이며, 정지 후 체크가 중단된다', async () => {
    const provider = new ScriptedProvider([true, true, true, true]);
    const worker = new HealthCheckWorker({ provider });
    worker.start(EV, { checkIntervalSec: 1 });

    await vi.advanceTimersByTimeAsync(1000);
    const callsAfterFirst = provider.healthCheckCalls;
    worker.stop();
    worker.stop(); // 멱등
    await vi.advanceTimersByTimeAsync(5000);
    expect(provider.healthCheckCalls).toBe(callsAfterFirst);
  });

  it('프로바이더 healthCheck 예외는 개별 인스턴스 실패로 흡수된다', async () => {
    const provider = new ScriptedProvider([true]);
    vi.spyOn(provider, 'healthCheck').mockRejectedValue(new Error('boom'));
    const worker = new HealthCheckWorker({ provider });
    const { drafts, onScore } = collectDrafts();
    worker.start(EV, { checkIntervalSec: 1, onScore });

    await vi.advanceTimersByTimeAsync(2000);
    expect(drafts).toHaveLength(0); // 예외 → 초안 없음, 워커는 생존
    worker.stop();
  });
});

describe('defaultEvaluateHealth (내장 2-of-3)', () => {
  it('문서화된 시맨틱: 2연속 성공 → up, 2연속 실패 → down', () => {
    expect(defaultEvaluateHealth([], { ok: true }).state).toBe('flaky_up');
    expect(defaultEvaluateHealth([{ ok: true }], { ok: true }).state).toBe('up');
    expect(defaultEvaluateHealth([{ ok: false }], { ok: false }).state).toBe('down');
    // 동점(창 내 성공1/실패1) → 현재 결과 방향으로 결정
    expect(defaultEvaluateHealth([{ ok: true }], { ok: false }).state).toBe('flaky_down');
    expect(defaultEvaluateHealth([{ ok: false }], { ok: true }).state).toBe('flaky_up');
  });

  it('교대 패턴은 flaky, 스텔러트는 결정적', () => {
    expect(defaultEvaluateHealth([{ ok: true }, { ok: false }], { ok: true }).state).toBe('flaky_up');
    expect(
      defaultEvaluateHealth([{ ok: true }, { ok: false }, { ok: true }, { ok: true }], { ok: true }).state,
    ).toBe('up');
  });
});

describe('헬스 이력 스토어', () => {
  it('MemoryHealthHistoryStore: append/load/clear + 캡', async () => {
    const store = new MemoryHealthHistoryStore();
    await store.append('i1', { ok: true });
    await store.append('i1', { ok: false });
    expect(await store.load('i1')).toEqual([{ ok: true }, { ok: false }]);
    await store.clear('i1');
    expect(await store.load('i1')).toEqual([]);
  });

  it('RedisHealthHistoryStore: hc:{id} 해시에 순번 필드로 기록, 순서 보장', async () => {
    const data = new Map<string, Record<string, string>>();
    const fakeRedis = {
      async hSet(key: string, field: string | number, value: string | number) {
        const h = data.get(key) ?? {};
        h[String(field)] = String(value);
        data.set(key, h);
        return 1;
      },
      async hGetAll(key: string) {
        return data.get(key) ?? {};
      },
      async del(key: string | string[]) {
        const keys = Array.isArray(key) ? key : [key];
        for (const k of keys) data.delete(k);
        return keys.length;
      },
    };
    const store = new RedisHealthHistoryStore(fakeRedis);
    await store.append('inst-9', { ok: true });
    await store.append('inst-9', { ok: false });
    await store.append('inst-9', { ok: true });
    expect(await store.load('inst-9')).toEqual([{ ok: true }, { ok: false }, { ok: true }]);
    expect(data.has('hc:inst-9')).toBe(true);
    await store.clear('inst-9');
    expect(await store.load('inst-9')).toEqual([]);
  });
});

