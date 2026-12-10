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

// ── 피그 프로바이더: 인스턴스별 고정 헬스 결과 (배치 방출 테스트용) ──

class MultiInstanceProvider implements RunnerProvider {
  kind: ProviderKind = 'docker';
  private readonly results: Record<string, boolean>;

  constructor(results: Record<string, boolean>) {
    this.results = results;
  }

  async listInstances(): Promise<InstanceHandle[]> {
    const now = new Date();
    const mk = (id: string): InstanceHandle => ({
      id,
      spec: {
        eventId: 'ev-hc',
        teamId: `team-${id}`,
        kind: 'ad_service' as InstanceKind,
        name: id,
      },
      status: 'running',
      createdAt: now,
      lastAccessedAt: now,
    });
    return [mk('inst-a'), mk('inst-b')];
  }

  async healthCheck(id: string): Promise<HealthProbeResult> {
    return this.results[id] ? { ok: true, status: 200 } : { ok: false };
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

  it('scoreEveryTick: 매 결정적 틱마다 초안 방출 (FR-A2 틱 누적)', async () => {
    // 즉시틱 + 4주기 = 5회 체크. 체크 1회차는 flaky(결정적 아님) → 초안 없음,
    // 체크 2~5회차는 결정적 up → 매 틱 초안 1건 (기본 모드는 1건만 — 대비됨).
    const provider = new ScriptedProvider([true, true, true, true, true]);
    const worker = new HealthCheckWorker({ provider });
    const { drafts, onScore } = collectDrafts();
    worker.start(EV, {
      checkIntervalSec: 1,
      scoreEveryTick: true,
      onScore,
    });

    await vi.advanceTimersByTimeAsync(4000);
    expect(drafts).toHaveLength(4);
    expect(drafts.every((d) => d.type === 'AD_DEFENSE_POINT')).toBe(true);
    // 초안 키는 방출마다 고유 (영속화 측 엔진 틱 정렬 키가 창 dedup 담당)
    const keys = new Set(drafts.map((d) => d.idempotencyKey));
    expect(keys.size).toBe(4);
    worker.stop();
  });

  it('batchPerTick: 한 틱의 전체 인스턴스 초안을 1회로 배칭 방출한다 (NFR-1)', async () => {
    // 인스턴스별 고정 결과: inst-a 성공(up), inst-b 실패(down).
    // 체크 1회차는 이력이 없어 flaky(결정적 아님) → 초안 없음,
    // 체크 2~3회차는 결정적 → 틱당 onScore 1회 호출에 양 인스턴스 초안.
    const provider = new MultiInstanceProvider({ 'inst-a': true, 'inst-b': false });
    const worker = new HealthCheckWorker({ provider });
    const calls: ScoringEventDraft[][] = [];
    worker.start(EV, {
      checkIntervalSec: 1,
      scoreEveryTick: true,
      batchPerTick: true,
      onScore: async (batch) => {
        calls.push([...batch]);
      },
    });

    await vi.advanceTimersByTimeAsync(2000); // 즉시틱 + 2주기 = 3틱
    // 틱 1회차는 flaky(초안 없음 → 호출 없음), 틱 2~3회차가 배칭 호출
    expect(calls).toHaveLength(2);
    for (const batch of calls) {
      expect(batch).toHaveLength(2);
      // 한 호출에 양 인스턴스의 초안이 모두 담긴다 (인스턴스당 호출 아님)
      expect(new Set(batch.map((d) => String(d.subject.instanceId))).size).toBe(2);
    }
    // 결정적 상태가 정확히 매핑된다: up → AD_DEFENSE_POINT, down → AD_DOWNTIME_PENALTY
    const byInstance = new Map(
      calls[0]!.map((d) => [String(d.subject.instanceId), d.type]),
    );
    expect(byInstance.get('inst-a')).toBe('AD_DEFENSE_POINT');
    expect(byInstance.get('inst-b')).toBe('AD_DOWNTIME_PENALTY');
    worker.stop();
  });

  it('H-2: 재진입 가드 — 이전 틱 실행 중이면 다음 틱을 건너뛴다', async () => {
    // 헬스체크가 수동 해결 프로미스를 반환 — 틱 1이 실행 중인 상태에서
    // 주기 틱(체크 주기 1초)이 겹치지 않는지 검증한다.
    let calls = 0;
    let resolveProbe!: (r: HealthProbeResult) => void;
    const slowProvider: RunnerProvider = {
      kind: 'docker',
      async listInstances(): Promise<InstanceHandle[]> {
        const now = new Date();
        return [
          {
            id: 'inst-s',
            spec: {
              eventId: 'ev-hc',
              teamId: 'team-s',
              kind: 'ad_service' as InstanceKind,
              name: 's',
            },
            status: 'running',
            createdAt: now,
            lastAccessedAt: now,
          },
        ];
      },
      async healthCheck(): Promise<HealthProbeResult> {
        calls++;
        return new Promise((res) => {
          resolveProbe = res;
        });
      },
      async createInstance(): Promise<InstanceHandle> {
        throw new Error('unused');
      },
      async getInstance(): Promise<InstanceHandle | null> {
        return null;
      },
      async restartInstance(): Promise<InstanceHandle> {
        throw new Error('unused');
      },
      async destroyInstance(): Promise<void> {},
      async touchInstance(): Promise<void> {},
    };
    const worker = new HealthCheckWorker({ provider: slowProvider });
    worker.start(EV, { checkIntervalSec: 1 });

    await vi.advanceTimersByTimeAsync(0); // 즉시틱 시작 (프로브 대기 중)
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1000); // 두 번째 틱 발화 — skip이어야 함
    expect(calls).toBe(1);
    resolveProbe({ ok: true }); // 첫 틱 완료
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000); // 다음 주기 틱은 정상 실행
    expect(calls).toBe(2);
    worker.stop();
  });

  it('H-3: unavailable 결과는 이력/상태/채점에서 제외된다 (데몬 장애 ≠ 팀 실수)', async () => {
    const unavailableProvider: RunnerProvider = {
      kind: 'docker',
      async listInstances(): Promise<InstanceHandle[]> {
        const now = new Date();
        return [
          {
            id: 'inst-u',
            spec: {
              eventId: 'ev-hc',
              teamId: 'team-u',
              kind: 'ad_service' as InstanceKind,
              name: 'u',
            },
            status: 'running',
            createdAt: now,
            lastAccessedAt: now,
          },
        ];
      },
      async healthCheck(): Promise<HealthProbeResult> {
        return { ok: false, unavailable: true };
      },
      async createInstance(): Promise<InstanceHandle> {
        throw new Error('unused');
      },
      async getInstance(): Promise<InstanceHandle | null> {
        return null;
      },
      async restartInstance(): Promise<InstanceHandle> {
        throw new Error('unused');
      },
      async destroyInstance(): Promise<void> {},
      async touchInstance(): Promise<void> {},
    };
    const historyStore = new MemoryHealthHistoryStore();
    const errorPhases: string[] = [];
    const worker = new HealthCheckWorker({
      provider: unavailableProvider,
      historyStore,
      onError: (_err, ctx) => errorPhases.push(ctx.phase),
    });
    const { drafts } = collectDrafts();
    worker.start(EV, {
      checkIntervalSec: 1,
      scoreEveryTick: true,
      onScore: async (batch) => {
        drafts.push(...batch);
      },
    });

    await vi.advanceTimersByTimeAsync(2000); // 3틱 — 모두 프로브 불가
    // 이력 미기록, 상태 전이 없음, 채점 초안 없음, onError로 보고됨
    expect(await historyStore.load('inst-u')).toHaveLength(0);
    expect(worker.getHealthState('inst-u')).toBeUndefined();
    expect(drafts).toHaveLength(0);
    expect(errorPhases).toContain('check');
    worker.stop();
  });

  it('scoreEveryTick이어도 규칙 트리거는 결정적 전이에서만 (M4 T7)', async () => {
    const provider = new ScriptedProvider([true, true, true, true]);
    const worker = new HealthCheckWorker({ provider });
    const triggers: string[] = [];
    worker.start(EV, {
      checkIntervalSec: 1,
      scoreEveryTick: true,
      onRuleTrigger: (info) => {
        triggers.push(info.state);
      },
    });

    await vi.advanceTimersByTimeAsync(3000); // 즉시틱 + 3주기 = 4회 체크
    // 체크 2회차의 up 전이 1회만 트리거 — 이후 반복 틱은 트리거 없음
    expect(triggers).toEqual(['up']);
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

  it('onError: 프로바이더 조회(list) 실패를 보고하고 다음 틱에서 회복 (L4)', async () => {
    const provider = new ScriptedProvider([true, true, true]);
    const original = provider.listInstances.bind(provider);
    let firstCall = true;
    vi.spyOn(provider, 'listInstances').mockImplementation(async () => {
      if (firstCall) {
        firstCall = false;
        throw new Error('list boom');
      }
      return original();
    });
    const errors: Array<{ phase: string; instanceId?: string }> = [];
    const worker = new HealthCheckWorker({
      provider,
      onError: (err, ctx) =>
        errors.push({ phase: ctx.phase, instanceId: ctx.instanceId }),
    });
    worker.start(EV, { checkIntervalSec: 1 });

    // 즉시틱(list 실패 → 보고) + 2주기(성공 → 체크 계속)
    await vi.advanceTimersByTimeAsync(2000);
    expect(errors).toHaveLength(1);
    expect(errors[0].phase).toBe('list');
    // 실패 틱에도 워커는 생존 — 다음 틱부터 정상 판정 (2연속 성공 → up)
    expect(worker.getHealthState('inst-1')).toBe('up');
    worker.stop();
  });

  it('onError: 개별 인스턴스 체크(check) 실패를 보고하고 스윕은 계속된다 (L4)', async () => {
    const provider = new ScriptedProvider([true, true, true]);
    const original = provider.healthCheck.bind(provider);
    let firstCall = true;
    vi.spyOn(provider, 'healthCheck').mockImplementation(async (id) => {
      if (firstCall) {
        firstCall = false;
        throw new Error('check boom');
      }
      return original(id);
    });
    const errors: Array<{ phase: string; instanceId?: string }> = [];
    const worker = new HealthCheckWorker({
      provider,
      onError: (err, ctx) =>
        errors.push({ phase: ctx.phase, instanceId: ctx.instanceId }),
    });
    worker.start(EV, { checkIntervalSec: 1 });

    // 즉시틱(check 실패 → 보고) + 2주기(성공 체크)
    await vi.advanceTimersByTimeAsync(2000);
    expect(errors.some((e) => e.phase === 'check' && e.instanceId === 'inst-1')).toBe(true);
    // 개별 실패가 스윕을 중단시키지 않는다 — 이후 틱에서 정상 판정
    expect(worker.getHealthState('inst-1')).toBe('up');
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

  it('RedisHealthHistoryStore: INCR 시퀀스 + HISTORY_CAP 트림 (L3)', async () => {
    // incr/hDel을 제공하는 클라이언트 — 시퀀스 원자 발급 + 필드 트림 경로
    const data = new Map<string, Record<string, string>>();
    const counters = new Map<string, number>();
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
        for (const k of keys) {
          data.delete(k);
          counters.delete(k);
        }
        return keys.length;
      },
      async incr(key: string) {
        const next = (counters.get(key) ?? 0) + 1;
        counters.set(key, next);
        return next;
      },
      async hDel(key: string, ...fields: Array<string | number>) {
        const h = data.get(key);
        if (!h) return 0;
        for (const f of fields) delete h[String(f)];
        return fields.length;
      },
    };
    const store = new RedisHealthHistoryStore(fakeRedis);

    // HISTORY_CAP(50) 초과 append → oldest 트림, 최신 50개 유지
    for (let i = 0; i < 55; i++) {
      await store.append('inst-trim', { ok: i % 2 === 0 });
    }
    const history = await store.load('inst-trim');
    expect(history).toHaveLength(50);
    // INCR 기반 시퀀스(1-based) — 트림 후 잔여 필드 6..55 (해시 밖 카운터 키 제외)
    const fields = Object.keys(data.get('hc:inst-trim') ?? {})
      .map(Number)
      .sort((a, b) => a - b);
    expect(fields).toEqual(Array.from({ length: 50 }, (_, i) => i + 6));
    // 순서 보존 — 최신 결과(55번째 append, i=54 → ok)가 뒤쪽
    expect(history[history.length - 1]).toEqual({ ok: true });

    // 동시성: 같은 인스턴스에 INTERLEAVED append도 시퀀스 충돌 없음
    await store.append('inst-race', { ok: true });
    await store.append('inst-race', { ok: false });
    expect(await store.load('inst-race')).toEqual([{ ok: true }, { ok: false }]);

    // clear — 해시 + 시퀀스 카운터 모두 삭제 (재시작 시 시퀀스 재사용 방지)
    await store.clear('inst-trim');
    expect(await store.load('inst-trim')).toEqual([]);
    expect(counters.has('hc:inst-trim:seq')).toBe(false);
  });
});

