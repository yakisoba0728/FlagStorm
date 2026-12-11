/**
 * InstanceManager 단위 테스트 — 프로바이더 무관 계약 검증.
 * 같은 계약 스윕을 FakeProvider/docker(피그 클라이언트)/local(실제 프로세스)에
 * 대해 실행해 프로바이더 추상화가 진짜 범용인지 증명한다.
 */
import { describe, expect, it, vi } from 'vitest';
import type { InstanceKind, ProviderKind } from '@flagstorm/shared';
import {
  DockerProvider,
  InstanceManager,
  LocalProvider,
  MemoryInstanceStore,
  specFromSnapshot,
  type InstanceHandle,
  type InstanceSpec,
  type RunnerProvider,
} from '../../src/providers/index.js';
import type { DockerClientLike } from '../../src/providers/docker.js';
import { pickFreePort } from '../helpers.js';

// ── 피그 프로바이더 (동기/결정적) ─────────────────────────

class FakeProvider implements RunnerProvider {
  kind: ProviderKind;
  createCalls: InstanceSpec[] = [];
  restartCalls: string[] = [];
  stopCalls: string[] = [];
  destroyCalls: string[] = [];
  touchCalls: string[] = [];
  private seq = 0;

  constructor(kind: ProviderKind = 'docker') {
    this.kind = kind;
  }

  async createInstance(spec: InstanceSpec): Promise<InstanceHandle> {
    this.createCalls.push(spec);
    const id = `fake-inst-${++this.seq}`;
    const now = new Date();
    // 결정론적 엔드포인트 — 매니저의 핸들 엔드포인트 병합 검증용
    return {
      id,
      spec,
      status: 'running',
      createdAt: now,
      lastAccessedAt: now,
      endpoint: `localhost:3276${this.seq}`,
    };
  }
  async getInstance(id: string): Promise<InstanceHandle | null> {
    return null;
  }
  async listInstances(): Promise<InstanceHandle[]> {
    return [];
  }
  async healthCheck(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
  async restartInstance(id: string): Promise<InstanceHandle> {
    this.restartCalls.push(id);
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
  async touchInstance(id: string): Promise<void> {
    this.touchCalls.push(id);
  }
}

const EV = '11111111-1111-1111-1111-111111111111';
const TEAM = '22222222-2222-2222-2222-222222222222';

function specFactory(overrides: Partial<InstanceSpec> = {}): () => InstanceSpec {
  return () => ({
    eventId: EV,
    teamId: TEAM,
    kind: 'ad_service',
    name: 'web',
    image: 'flagstorm/web:latest',
    command: 'node server.js',
    ports: [{ internal: 8080, protocol: 'http' }],
    healthcheck: { type: 'http', path: '/' },
    ...overrides,
  });
}

/** 프로바이더 무관 계약 스윕 — 모든 프로바이더가 만족해야 하는 핵심 동작 */
function describeManagerContract(makeProvider: () => { provider: RunnerProvider; extra?: () => Promise<void> }) {
  describe('InstanceManager 계약', () => {
    it('지연 생성: 최초 접근 시에만 생성되고, 재호출은 기존 인스턴스를 재사용한다', async () => {
      const { provider, extra } = makeProvider();
      const store = new MemoryInstanceStore();
      const manager = new InstanceManager(provider, store);

      const first = await manager.ensureInstance(EV, TEAM, 'ad_service', 'svc-1', specFactory());
      expect(first.status).toBe('running');
      expect(first.providerRef).toBeTruthy();

      const second = await manager.ensureInstance(EV, TEAM, 'ad_service', 'svc-1', specFactory());
      expect(second.id).toBe(first.id);
      if ('createCalls' in provider) {
        expect((provider as FakeProvider).createCalls).toHaveLength(1);
      }
      await extra?.();
    });

    it('정지된 인스턴스는 ensureInstance로 깨어난다 (재시작)', async () => {
      const { provider, extra } = makeProvider();
      const store = new MemoryInstanceStore();
      const manager = new InstanceManager(provider, store);
      const row = await manager.ensureInstance(EV, TEAM, 'ad_service', null, specFactory());
      await store.update(row.id, { status: 'stopped' });

      const woken = await manager.ensureInstance(EV, TEAM, 'ad_service', null, specFactory());
      expect(woken.status).toBe('running');
      if (provider instanceof FakeProvider) {
        expect(provider.restartCalls).toHaveLength(1);
      }
      await extra?.();
    });

    it('TTL 회수: idleStopMin 초과 시 정지, destroyHr 초과 시 폐기', async () => {
      const { provider, extra } = makeProvider();
      const store = new MemoryInstanceStore();
      let clock = new Date('2026-01-01T00:00:00Z');
      const manager = new InstanceManager(provider, store, { now: () => clock });

      const row = await manager.ensureInstance(EV, TEAM, 'koth_service', 'hill-1', specFactory());
      expect(row.status).toBe('running');

      // +31분 아이들 → 정지
      clock = new Date(clock.getTime() + 31 * 60_000);
      let transitions = await manager.reapIdle({ idleStopMin: 30, destroyHr: 4 }, clock);
      expect(transitions).toHaveLength(1);
      expect(transitions[0]).toMatchObject({ instanceId: row.id, from: 'running', to: 'stopped', reason: 'idle_stop' });
      const stopped = await store.get(row.id);
      expect(stopped?.status).toBe('stopped');

      // 같은 시각 재스윕 → 추가 전이 없음 (멱등)
      transitions = await manager.reapIdle({ idleStopMin: 30, destroyHr: 4 }, clock);
      expect(transitions).toHaveLength(0);

      // +5시간 아이들 → 폐기
      clock = new Date(clock.getTime() + 5 * 3_600_000);
      transitions = await manager.reapIdle({ idleStopMin: 30, destroyHr: 4 }, clock);
      expect(transitions).toHaveLength(1);
      expect(transitions[0]).toMatchObject({ instanceId: row.id, from: 'stopped', to: 'destroyed', reason: 'idle_destroy' });
      const destroyed = await store.get(row.id);
      expect(destroyed?.status).toBe('destroyed');
      expect(destroyed?.destroyedAt).toEqual(clock);

      await extra?.();
    });

    it('pending 인스턴스도 idleStopMin 초과 시 정지 회수된다', async () => {
      const { provider, extra } = makeProvider();
      const store = new MemoryInstanceStore();
      let clock = new Date('2026-01-01T00:00:00Z');
      const manager = new InstanceManager(provider, store, { now: () => clock });
      const row = await store.insert({
        id: '55555555-5555-5555-5555-555555555555',
        eventId: EV,
        teamId: TEAM,
        provider: provider.kind,
        providerRef: 'pending-ref',
        kind: 'challenge_service',
        refId: null,
        status: 'pending',
        lastAccessedAt: null,
        createdAt: clock,
        destroyedAt: null,
      });

      clock = new Date(clock.getTime() + 31 * 60_000);
      const transitions = await manager.reapIdle({ idleStopMin: 30, destroyHr: 4 }, clock);
      expect(transitions).toHaveLength(1);
      expect(transitions[0]).toMatchObject({ instanceId: row.id, from: 'pending', to: 'stopped', reason: 'idle_stop' });
      expect((await store.get(row.id))?.status).toBe('stopped');
      if (provider instanceof FakeProvider) {
        expect(provider.stopCalls).toContain('pending-ref');
      }
      await extra?.();
    });

    it('resetInstance: 폐기+재생성, 감사 가능한 before/after 반환', async () => {
      const { provider, extra } = makeProvider();
      const store = new MemoryInstanceStore();
      const manager = new InstanceManager(provider, store);
      const before = await manager.ensureInstance(EV, TEAM, 'ad_service', 'svc-9', specFactory());

      const result = await manager.resetInstance(before.id);
      expect(result.action).toBe('instance.reset');
      expect(result.actor).toEqual({ type: 'system', name: 'InstanceManager' });
      expect(result.before?.id).toBe(before.id);
      expect(result.after?.id).toBe(before.id);
      expect(result.after?.status).toBe('running');
      // 엔드포인트 병합 — store 행에 없는 편의 필드를 핸들에서 채워
      // 반환해야 한다 (ensureInstance/recreate와 동일 패턴). 최초 생성이
      // seq1(32761), 리셋 재생성이 seq2이므로 32762.
      expect(result.after?.endpoint).toBe('localhost:32762');
      if (provider instanceof FakeProvider) {
        expect(provider.destroyCalls).toContain(before.providerRef);
        expect(provider.createCalls).toHaveLength(2);
      }
      await extra?.();
    });
  });
}

describeManagerContract(() => ({ provider: new FakeProvider('docker') }));
describeManagerContract(() => ({ provider: new FakeProvider('local') }));

describe('InstanceManager × 실제 프로바이더', () => {
  it('DockerProvider(피그 클라이언트)와 동작한다', async () => {
    const fakeContainer = {
      async inspect() {
        return { Id: 'cid-1', State: { Status: 'running' }, NetworkSettings: { Ports: { '8080/tcp': [{ HostPort: '32770' }] } } };
      },
      async start() {
        return {};
      },
      async stop() {
        return {};
      },
      async restart() {
        return {};
      },
      async remove() {
        return {};
      },
    };
    const client: DockerClientLike = {
      async createContainer() {
        return { ...fakeContainer, id: 'cid-docker-1' };
      },
      getContainer() {
        return fakeContainer as never;
      },
      async listContainers() {
        return [];
      },
      async createNetwork() {
        return { id: 'net-1' };
      },
      async removeNetwork() {
        return {};
      },
      async pull() {
        return { stream: 'fake-pull-stream' };
      },
      followProgress(_stream: unknown, onFinished: (err: unknown) => void) {
        onFinished(null, []);
      },
    };
    const provider = new DockerProvider({ docker: client });
    const manager = new InstanceManager(provider, new MemoryInstanceStore());
    const row = await manager.ensureInstance(EV, TEAM, 'challenge_service', 'ch-1', specFactory());
    expect(row.status).toBe('running');
    expect(row.endpoint).toBe('localhost:32770');
    await manager.resetInstance(row.id);
    await provider.destroyInstance(row.providerRef!);
  });

  it('LocalProvider(실제 프로세스)와 동작한다', async () => {
    const provider = new LocalProvider();
    const manager = new InstanceManager(provider, new MemoryInstanceStore());
    // OS 할당 에페메럴 포트 — 랜덤 포트 방식의 충돌(EADDRINUSE) flake 제거
    const port = await pickFreePort();
    const row = await manager.ensureInstance(EV, TEAM, 'ad_service', 'svc-1', () => ({
      eventId: EV,
      teamId: TEAM,
      kind: 'ad_service',
      name: 'live-web',
      command: `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(${port})"`,
      ports: [{ internal: port, protocol: 'http' }],
      healthcheck: { type: 'http' },
    }));
    expect(row.status).toBe('running');

    // 프로세스가 실제로 뜰 때까지 폴링
    const deadline = Date.now() + 8000;
    let ok = false;
    while (Date.now() < deadline && !ok) {
      ok = (await provider.healthCheck(row.providerRef!)).ok;
      if (!ok) await new Promise((r) => setTimeout(r, 150));
    }
    expect(ok).toBe(true);

    const touched = await manager.touchInstance(row.id);
    expect(touched?.lastAccessedAt).toBeInstanceOf(Date);

    const reset = await manager.resetInstance(row.id);
    expect(reset.after?.status).toBe('running');

    // 정리: 매니저가 재생성한 프로세스도 폐기
    await provider.destroyInstance(reset.after!.providerRef!);
    expect(provider.listProcesses()).toHaveLength(0);
  });
});

describe('InstanceManager 스펙 캐시', () => {
  it('resetInstance에 specFactory를 주입하면 캐시 없이도 재생성한다', async () => {
    const provider = new FakeProvider();
    const store = new MemoryInstanceStore();
    const manager = new InstanceManager(provider, store);
    // store에 직접 행을 넣고(캐시 없음) 리셋 — specFactory 필수 경로
    const row = await store.insert({
      id: '33333333-3333-3333-3333-333333333333',
      eventId: EV,
      teamId: TEAM,
      provider: 'docker',
      providerRef: 'ext-1',
      kind: 'range',
      refId: null,
      status: 'running',
      lastAccessedAt: new Date(),
      createdAt: new Date(),
      destroyedAt: null,
    });
    const result = await manager.resetInstance(row.id, specFactory({ kind: 'range', name: 'range-reset' }));
    expect(result.after?.status).toBe('running');
    expect(provider.createCalls[0]!.kind).toBe('range');
    expect(provider.destroyCalls).toContain('ext-1');
  });

  it('스펙을 모르면 resetInstance는 명시적 오류', async () => {
    const provider = new FakeProvider();
    const store = new MemoryInstanceStore();
    const manager = new InstanceManager(provider, store);
    await store.insert({
      id: '44444444-4444-4444-4444-444444444444',
      eventId: EV,
      teamId: TEAM,
      provider: 'local',
      providerRef: 'p-1',
      kind: 'range',
      refId: null,
      status: 'running',
      lastAccessedAt: new Date(),
      createdAt: new Date(),
      destroyedAt: null,
    });
    await expect(manager.resetInstance('44444444-4444-4444-4444-444444444444')).rejects.toThrow(/스펙/);
  });
});

describe('spec_snapshot 양쪽 형태 복원 (specFromSnapshot)', () => {
  it('원시 InstanceSpec 형태 — eventId/teamId 직접 복원', () => {
    const spec = specFromSnapshot({
      eventId: 'e1',
      teamId: 't1',
      kind: 'range',
      name: 'svc-1',
    });
    expect(spec).toMatchObject({ eventId: 'e1', teamId: 't1', kind: 'range' });
  });

  it('래퍼 형태 (ranges.ts writeSpecSnapshot) — 중첩 spec에서 복원', () => {
    const spec = specFromSnapshot({
      template: { id: 'tpl-1', slug: 'web-stack', version: 1 },
      spec: { eventId: 'e1', teamId: 't1', kind: 'range', name: 'range:web-stack:v1' },
      nodes: [],
      quotas: {},
      objectives: [],
    });
    expect(spec).toMatchObject({ eventId: 'e1', teamId: 't1', name: 'range:web-stack:v1' });
  });

  it('스냅샷 없음/메타데이터만 — null (호출자가 폴백 처리)', () => {
    expect(specFromSnapshot(null)).toBeNull();
    expect(specFromSnapshot(undefined)).toBeNull();
    expect(specFromSnapshot({ template: { id: 'x' }, nodes: [] })).toBeNull();
  });

  it('캐시 없이 래퍼 형태 스냅샷만 있는 정지 인스턴스 — ensureInstance가 재생성한다', async () => {
    // 재시작 후 시나리오: 매니저 specCache 비어 있음 + 라우트 계층이 기록한
    // 래퍼 형태 스냅샷만 존재 → recreate가 중첩 spec을 정규화해 사용한다.
    // (원시 캐스트였다면 eventId undefined → 프로바이더 크래시)
    const provider = new FakeProvider();
    const store = new MemoryInstanceStore();
    const manager = new InstanceManager(provider, store);
    await store.insert({
      id: '77777777-7777-7777-7777-777777777777',
      eventId: EV,
      teamId: TEAM,
      provider: 'docker',
      providerRef: null,
      kind: 'range',
      refId: null,
      status: 'stopped',
      lastAccessedAt: new Date(),
      createdAt: new Date(),
      destroyedAt: null,
      specSnapshot: {
        template: { id: 'tpl-1', slug: 'web-stack', version: 1 },
        spec: { eventId: EV, teamId: TEAM, kind: 'range', name: 'range:web-stack:v1' },
        nodes: [],
        quotas: {},
        objectives: [],
      },
    });

    const woken = await manager.ensureInstance(EV, TEAM, 'range', null, specFactory());
    expect(woken.status).toBe('running');
    expect(provider.createCalls).toHaveLength(1);
    expect(provider.createCalls[0]).toMatchObject({
      eventId: EV,
      teamId: TEAM,
      kind: 'range',
    });
    // 매니저 쓰기 후 스냅샷: 라우트 계층 메타데이터 + 최상위 스펙 필드 공존 (왕복 보존)
    const stored = await store.get(woken.id);
    expect(stored?.specSnapshot).toMatchObject({
      template: { id: 'tpl-1' },
      eventId: EV,
      teamId: TEAM,
    });
  });
});