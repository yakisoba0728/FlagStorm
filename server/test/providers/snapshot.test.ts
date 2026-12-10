/**
 * M5 프로바이더 스냅샷 테스트 (FR-C2 — snapshotInstance 선택 메서드).
 * 검증:
 * - DockerProvider: container.commit() 호출 + 이미지 참조 ref + 메타데이터,
 *   commit 실패/미지원 시 메타데이터 전용 스냅샷 폴백 (예외 미전파).
 * - LocalProvider: 메타데이터 전용 스냅샷(spec+env JSON), 없는 인스턴스는 예외.
 * 실제 Docker 불필요 — 피그 클라이언트 (docker.test.ts 패턴 미러).
 */
import { describe, expect, it } from 'vitest';
import {
  DockerProvider,
  type DockerClientLike,
  type DockerContainerLike,
  type DockerInspectLike,
  type DockerListEntryLike,
  type DockerNetworkLike,
} from '../../src/providers/docker.js';
import { LocalProvider } from '../../src/providers/local.js';
import type { InstanceSnapshot, InstanceSpec } from '../../src/providers/types.js';

// ── 피그 클라이언트 (commit 포함/제외 variants) ─────────────────────

class FakeContainer implements DockerContainerLike {
  id: string;
  commits: Array<Record<string, unknown>> = [];
  commitShouldThrow: Error | null = null;

  constructor(id: string) {
    this.id = id;
  }

  async inspect(): Promise<DockerInspectLike> {
    return { Id: this.id, State: { Status: 'running' } };
  }
  async start() {
    return {};
  }
  async stop() {
    return {};
  }
  async remove() {
    return {};
  }
  async commit(opts?: Record<string, unknown>): Promise<{ Id?: string }> {
    if (this.commitShouldThrow) throw this.commitShouldThrow;
    this.commits.push(opts ?? {});
    return { Id: `sha256:committed-${this.id}` };
  }
}

class FakeDockerClient implements DockerClientLike {
  containers = new Map<string, FakeContainer>();
  private seq = 0;

  async createNetwork(_opts: Record<string, unknown>): Promise<DockerNetworkLike> {
    return { id: 'net-1', Name: 'flagstorm-test' };
  }
  async removeNetwork(_nameOrId: string) {
    return {};
  }
  async createContainer(opts: Record<string, unknown>) {
    const id = `snapcid${++this.seq}`;
    const container = new FakeContainer(id);
    void opts;
    this.containers.set(id, container);
    return Object.assign(container, { Id: id });
  }
  getContainer(id: string): DockerContainerLike {
    const c = this.containers.get(id);
    if (!c) throw new Error(`No such container: ${id}`);
    return c;
  }
  async listContainers(): Promise<DockerListEntryLike[]> {
    return [...this.containers.entries()].map(([id, c]) => ({
      Id: id,
      State: 'running',
    }));
  }

  async pull(_repoTag: string) {
    return { stream: 'fake-pull-stream' };
  }
  followProgress(_stream: unknown, onFinished: (err: unknown) => void) {
    onFinished(null, []);
  }
}

const RANGE_SPEC: InstanceSpec = {
  eventId: 'ev-m5',
  teamId: 'team-m5',
  kind: 'range',
  name: 'range:web-stack:v1',
  image: 'flagstorm/web:latest',
  command: 'node server.js',
  ports: [{ internal: 8080, protocol: 'http' }],
  healthcheck: { type: 'http', path: '/health' },
  resources: { cpu: '1', memoryMb: 512, diskMb: 1024 },
};

// ── DockerProvider.snapshotInstance ─────────────────────────

describe('DockerProvider.snapshotInstance', () => {
  it('커밋 성공 — 이미지 참조 ref + committed 메타데이터', async () => {
    const docker = new FakeDockerClient();
    const provider = new DockerProvider({ docker, host: 'testhost' });
    const handle = await provider.createInstance(RANGE_SPEC);

    const snap: InstanceSnapshot = await provider.snapshotInstance(handle.id);

    // 커밋 호출 확인 (repo/tag)
    const container = docker.containers.get(handle.id)!;
    expect(container.commits).toHaveLength(1);
    expect(container.commits[0]).toMatchObject({ repo: 'flagstorm/snapshot' });
    const tag = String((container.commits[0] as { tag: string }).tag);
    expect(tag).toMatch(new RegExp(`^${handle.id}-\\d+$`));

    // ref = 커밋 이미지 참조 (플랜 §3.1.2: flagstorm/snapshot:{instanceId}:{ts} 계열)
    expect(snap.ref).toBe(`flagstorm/snapshot:${tag}`);
    expect(snap.metadata).toMatchObject({
      provider: 'docker',
      instanceId: handle.id,
      image: `sha256:committed-${handle.id}`,
      committed: true,
    });
    expect(snap.metadata.spec).toMatchObject({ kind: 'range', name: RANGE_SPEC.name });
    expect(typeof snap.metadata.capturedAt).toBe('string');
    expect(new Date(String(snap.metadata.capturedAt)).toString()).not.toBe('Invalid Date');
  });

  it('커밋 실패 — 메타데이터 전용 스냅샷으로 폴백 (예외 미전파)', async () => {
    const docker = new FakeDockerClient();
    const provider = new DockerProvider({ docker });
    const handle = await provider.createInstance(RANGE_SPEC);
    docker.containers.get(handle.id)!.commitShouldThrow = new Error('daemon 500');

    const snap = await provider.snapshotInstance(handle.id);

    // 폴백 ref: `snapshot:{instanceId}:{ts}` — 예외 대신 메타데이터 스냅샷
    expect(snap.ref).toMatch(/^snapshot:snapcid\d+:\d+$/);
    expect(snap.metadata).toMatchObject({
      provider: 'docker',
      instanceId: handle.id,
      image: null,
      committed: false,
    });
    expect(snap.metadata.spec).toMatchObject({ kind: 'range' });
  });

  it('없는 인스턴스 — 여전히 메타데이터 폴백 반환 (오류 정책: 원시 오류 미전파)', async () => {
    const provider = new DockerProvider({ docker: new FakeDockerClient() });
    const snap = await provider.snapshotInstance('no-such-instance');
    expect(snap.ref).toMatch(/^snapshot:no-such-instance:\d+$/);
    expect(snap.metadata).toMatchObject({
      provider: 'docker',
      instanceId: 'no-such-instance',
      committed: false,
    });
    expect(snap.metadata.spec).toBeNull();
  });
});

// ── LocalProvider.snapshotInstance ──────────────────────────

describe('LocalProvider.snapshotInstance', () => {
  it('메타데이터 전용 스냅샷 — spec+env JSON (커밋 이미지 없음)', async () => {
    const provider = new LocalProvider();
    const handle = await provider.createInstance({
      ...RANGE_SPEC,
      env: { FLAGSTORM_MODE: 'range' },
    });

    const snap = await provider.snapshotInstance(handle.id);

    // 메타데이터 전용 ref: `local-snapshot:{instanceId}:{ts}`
    expect(snap.ref).toMatch(/^local-snapshot:[0-9a-f-]+:\d+$/);
    expect(snap.metadata).toMatchObject({
      provider: 'local',
      instanceId: handle.id,
      committed: false,
    });
    expect(snap.metadata.spec).toMatchObject({ kind: 'range', name: RANGE_SPEC.name });
    expect(snap.metadata.env).toEqual({ FLAGSTORM_MODE: 'range' });

    await provider.destroyInstance(handle.id);
  });

  it('없는 인스턴스 — 예외 (로컬 프로바이더 관례: restart/stop과 동일)', async () => {
    const provider = new LocalProvider();
    await expect(provider.snapshotInstance('missing-id')).rejects.toThrow(
      /missing-id/,
    );
  });
});