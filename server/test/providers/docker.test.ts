/**
 * DockerProvider 단위 테스트 — 가짜 DockerClientLike 사용 (실제 Docker 불필요).
 * 검증: 컨테이너 설정(레이블/쿼터/포트/캐핑), 헬스체크 매핑, 오류 경로, 멱등 destroy,
 *       의존성 주입 없는 기본 클라이언트 경로 (dockerode 인스턴스화).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  DockerProvider,
  IMAGE_PULL_TIMEOUT_MS,
  IMAGE_REF_PATTERN,
  LABEL_EVENT,
  LABEL_INSTANCE,
  LABEL_KIND,
  LABEL_TEAM,
  type DockerClientLike,
  type DockerContainerLike,
  type DockerInspectLike,
  type DockerListEntryLike,
} from '../../src/providers/docker.js';
import type { InstanceSpec } from '../../src/providers/types.js';

// ── 기본 클라이언트 경로용 dockerode 목 (의존성 주입 없이 생성될 때만 사용) ──
// 기존 테스트들은 opts.docker 피그 클라이언트를 주입하므로 이 목의 영향을
// 받지 않는다 (분기는 DockerProvider 생성자의 opts.docker 분기에서 일어난다).
vi.mock('dockerode', () => {
  class MockDockerClient {
    async createNetwork(opts: Record<string, unknown>) {
      return { id: 'mock-net-1', Name: String(opts.Name ?? '') };
    }
    async removeNetwork() {
      return {};
    }
    async createContainer(opts: Record<string, unknown>) {
      void opts;
      return {
        id: 'mock-cid-default',
        start: async () => ({}),
        inspect: async () => ({
          Id: 'mock-cid-default',
          State: { Status: 'running' },
          NetworkSettings: {
            Ports: { '8080/tcp': [{ HostPort: '32777' }] },
          },
        }),
        remove: async () => ({}),
        stop: async () => ({}),
        restart: async () => ({}),
      };
    }
    async listContainers() {
      return [];
    }
    async pull(_repoTag: string) {
      return { stream: 'mock-pull-stream' };
    }
    followProgress(_stream: unknown, onFinished: (err: unknown) => void) {
      onFinished(null, []);
    }
  }
  return { default: MockDockerClient };
});

// ── 이미지 참조 검증 (보안 리뷰: parser differential + SSRF) ──
describe('IMAGE_REF_PATTERN (Docker 이미지 참조 검증)', () => {
  it('일반적인 이미지 참조를 허용한다', () => {
    const valid = [
      'alpine', // 축약형
      'alpine:3.20', // name:tag
      'flagstorm/challenge:latest', // 경로:태그
      'registry:5000/img', // 레지스트리:포트/경로
      'registry:5000/img:tag', // 레지스트리:포트/경로:태그
      `img@sha256:${'a1b2c3d4e5f6'.repeat(6)}`, // 다이제스트 (알고리즘:hex)
      'img:tag@sha256:abc123', // 태그 + 다이제스트
      'my.registry.io:8443/team/project-img_v2:1.0.0-rc.1', // 복합.Valid
    ];
    for (const v of valid) {
      expect(IMAGE_REF_PATTERN.test(v), v).toBe(true);
    }
  });

  it('위험 문자 포함 참조를 거부한다 (SSRF/인jection 방지)', () => {
    const invalid = [
      'alpine; rm -rf /',
      'img name',
      'img$(whoami)',
      "img'quote",
      'img"quote',
      'img|pipe',
      'img\nnewline',
      'img;semicolon',
      'img&background',
      '',
    ];
    for (const v of invalid) {
      expect(IMAGE_REF_PATTERN.test(v), v).toBe(false);
    }
  });
});

// ── 피그 클라이언트 ─────────────────────────

class FakeContainer implements DockerContainerLike {
  id: string;
  inspectState = 'running';
  healthStatus: string | undefined;
  hostPort = '32768';
  started = 0;
  stopped = 0;
  restarted = 0;
  removed = 0;

  constructor(id: string) {
    this.id = id;
  }

  async inspect(): Promise<DockerInspectLike> {
    return {
      Id: this.id,
      State: {
        Status: this.inspectState,
        ...(this.healthStatus ? { Health: { Status: this.healthStatus } } : {}),
      },
      NetworkSettings: {
        Ports: { '8080/tcp': [{ HostPort: this.hostPort }] },
      },
    };
  }

  async start() {
    this.started++;
    this.inspectState = 'running';
    return {};
  }
  async stop() {
    this.stopped++;
    this.inspectState = 'exited';
    return {};
  }
  async restart() {
    this.restarted++;
    return {};
  }
  async remove() {
    this.removed++;
    return {};
  }
}

class FakeDockerClient implements DockerClientLike {
  containers = new Map<string, FakeContainer>();
  createdConfigs: Array<Record<string, unknown>> = [];
  createdNetworks: Array<Record<string, unknown>> = [];
  removedNetworks: string[] = [];
  failCreateWith: Error | null = null;
  /** createNetwork 강제 실패 (네트워크 격리 테스트용) */
  failCreateNetworkWith: Error | null = null;
  private seq = 0;

  async createNetwork(opts: Record<string, unknown>) {
    if (this.failCreateNetworkWith) throw this.failCreateNetworkWith;
    this.createdNetworks.push(opts);
    return { id: `net-${this.createdNetworks.length}`, Name: String(opts.Name ?? '') };
  }

  async removeNetwork(nameOrId: string) {
    this.removedNetworks.push(nameOrId);
    return {};
  }

  async createContainer(opts: Record<string, unknown>) {
    if (this.failCreateWith) throw this.failCreateWith;
    const id = `fakecid${++this.seq}`;
    const container = new FakeContainer(id);
    // 실제 docker와 동일하게: remove는 컨테이너를 조회 대상에서 제거한다
    container.remove = async () => {
      container.removed++;
      this.containers.delete(id);
      return {};
    };
    this.containers.set(id, container);
    this.createdConfigs.push(opts);
    return Object.assign(container, { Id: id });
  }

  getContainer(id: string): DockerContainerLike {
    const c = this.containers.get(id);
    if (!c) throw new Error(`No such container: ${id}`);
    return c;
  }

  async listContainers(_opts?: Record<string, unknown>): Promise<DockerListEntryLike[]> {
    return [...this.containers.entries()].map(([id, c]) => ({
      Id: id,
      State: c.inspectState,
    }));
  }

  /** pull된 이미지 참조 기록 — createInstance의 풀 호출 단정용 */
  pulledImages: string[] = [];
  async pull(repoTag: string) {
    this.pulledImages.push(repoTag);
    return { stream: 'fake-pull-stream' };
  }
  followProgress(_stream: unknown, onFinished: (err: unknown) => void) {
    onFinished(null, []);
  }
}

const SPEC: InstanceSpec = {
  eventId: 'ev-1',
  teamId: 'team-1',
  kind: 'ad_service',
  name: 'web',
  image: 'flagstorm/web:latest',
  command: 'node server.js',
  ports: [{ internal: 8080, protocol: 'http' }, { internal: 80, protocol: 'tcp' }],
  healthcheck: { type: 'http', path: '/health', expectStatus: 200 },
  resources: { cpu: '0.5', memoryMb: 256 },
  env: { FLAGSTORM_TEAM: 'team-1' },
  refId: 'svc-1',
};

function makeProvider(client: FakeDockerClient, probe?: ReturnType<typeof vi.fn>) {
  return new DockerProvider({
    docker: client,
    ...(probe ? { probe: probe as never } : {}),
  });
}

describe('DockerProvider allowedRegistries (SSRF 강화)', () => {
  it('allowlist 내 레지스트리 참조 — 생성 성공 + 이미지 풀 호출', async () => {
    const client = new FakeDockerClient();
    const provider = new DockerProvider({
      docker: client,
      allowedRegistries: ['registry.example.com', 'ghcr.io'],
    });
    const handle = await provider.createInstance({
      ...SPEC,
      image: 'registry.example.com/team/web:1.0',
    });
    expect(handle.status).toBe('running');
    // dockerode v5 경로: 최상위 pull(repoTag) + followProgress 완료 대기
    expect(client.pulledImages).toContain('registry.example.com/team/web:1.0');
  });

  it('allowlist 외 레지스트리 — error 핸들 반환 (원시 오류 미전파)', async () => {
    const provider = new DockerProvider({
      docker: new FakeDockerClient(),
      allowedRegistries: ['registry.example.com'],
    });
    const handle = await provider.createInstance({ ...SPEC, image: 'evil.io/img:latest' });
    expect(handle.status).toBe('error');
    expect(handle.error).toMatch(/allowlist/);
  });

  it('레지스트리 호스트 없는 참조(Docker Hub) — allowlist 있어도 허용', async () => {
    const provider = new DockerProvider({
      docker: new FakeDockerClient(),
      allowedRegistries: ['registry.example.com'],
    });
    const handle = await provider.createInstance({ ...SPEC, image: 'nginx:1.25' });
    expect(handle.status).toBe('running');
  });

  it('구문 오류 이미지명 — 에러 메시지가 새니타이즈된다 (로그 인젝션 방지)', async () => {
    const provider = new DockerProvider({ docker: new FakeDockerClient() });
    const handle = await provider.createInstance({ ...SPEC, image: 'bad image\nname' });
    expect(handle.status).toBe('error');
    expect(handle.error).toMatch(/Invalid Docker image reference/);
    // 줄바꿈 등 제어문자가 메시지에 그대로 흐르지 않는다
    expect(handle.error).not.toMatch(/[\r\n]/);
  });
});

describe('DockerProvider 이미지 풀 리소스 회수 (보안 리뷰: 리소스 고갈)', () => {
  it('풀 타임아웃 — 진행 중 스트림을 destroy하고 인스턴스 생성은 계속된다', async () => {
    vi.useFakeTimers();
    try {
      const destroy = vi.fn();
      // pull은 스트림을 반환하지만 followProgress가 영구히 콜백하지 않는
      // 행(hang)을 시뮬레이션 — 타임아웃 경로와 스트림 회수를 검증한다.
      const client: DockerClientLike = {
        async createContainer() {
          return {
            id: 'cid-timeout',
            start: async () => ({}),
            inspect: async () => ({
              Id: 'cid-timeout',
              State: { Status: 'running' },
              NetworkSettings: { Ports: {} },
            }),
            remove: async () => ({}),
          };
        },
        getContainer() {
          return {} as never;
        },
        async listContainers() {
          return [];
        },
        async createNetwork() {
          return { id: 'net-timeout' };
        },
        async removeNetwork() {
          return {};
        },
        async pull() {
          return { destroy };
        },
        followProgress() {
          // 의도적으로 아무것도 하지 않음 — 행 시뮬레이션
        },
      };
      const provider = new DockerProvider({ docker: client });
      const pending = provider.createInstance({ ...SPEC, image: 'nginx:1.25' });
      await vi.advanceTimersByTimeAsync(IMAGE_PULL_TIMEOUT_MS + 1_000);
      const handle = await pending;
      // 풀 타임아웃은 인스턴스 생성을 실패시키지 않는다 (best-effort)
      expect(handle.status).toBe('running');
      // 타임아웃 시 진행 중 스트림이 폐기되어 버퍼/소켓이 회수된다
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DockerProvider.createInstance', () => {
  it('레이블/재시작 정책/최소 권한/쿼터/동적 포트를 설정한다', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    const handle = await provider.createInstance(SPEC);

    expect(handle.status).toBe('running');
    expect(handle.endpoint).toBe('localhost:32768');

    const config = client.createdConfigs[0]! as {
      Image: string;
      Cmd: string[];
      Env: string[];
      User: string;
      Labels: Record<string, string>;
      ExposedPorts: Record<string, unknown>;
      HostConfig: {
        RestartPolicy: { Name: string };
        CapDrop: string[];
        CapAdd?: string[];
        Privileged: boolean;
        ReadonlyRootfs: boolean;
        PidsLimit: number;
        NetworkMode: string;
        Memory?: number;
        MemorySwap?: number;
        CpuShares?: number;
        Tmpfs: Record<string, string>;
        PortBindings: Record<string, Array<{ HostPort: string }>>;
      };
    };
    expect(config.Image).toBe('flagstorm/web:latest');
    // 비루트 실행 + 포크 폭주 방지
    expect(config.User).toBe('65534:65534');
    expect(config.HostConfig.PidsLimit).toBe(256);
    // 팀별 격리 네트워크 (FR-A8)
    expect(config.HostConfig.NetworkMode).toBe('flagstorm-ev-1-team-1');
    expect(config.Cmd).toEqual(['sh', '-c', 'node server.js']);
    expect(config.Env).toContain('FLAGSTORM_TEAM=team-1');
    expect(config.Labels[LABEL_EVENT]).toBe('ev-1');
    expect(config.Labels[LABEL_TEAM]).toBe('team-1');
    expect(config.Labels[LABEL_KIND]).toBe('ad_service');
    expect(config.Labels[LABEL_INSTANCE]).toBe('web');
    // 동적 호스트 포트 (docker 자동 할당)
    expect(config.HostConfig.PortBindings['8080/tcp']).toEqual([{ HostPort: '' }]);
    expect(config.ExposedPorts).toHaveProperty('8080/tcp');
    expect(config.ExposedPorts).toHaveProperty('80/tcp');
    // 재시작 정책 + 최소 권한
    expect(config.HostConfig.RestartPolicy.Name).toBe('unless-stopped');
    expect(config.HostConfig.CapDrop).toEqual(['ALL']);
    expect(config.HostConfig.Privileged).toBe(false);
    expect(config.HostConfig.ReadonlyRootfs).toBe(true);
    // read-only rootfs에서 쓰기 가능한 일반 경로 — 이미지 무관 tmp 마운트
    // (누락 시 nginx 등 쓰기 필요한 이미지가 기동 실패 — 라이브 스모크에서 발견).
    // mode=1777: docker tmpfs 기본 755는 비루트 컨테이너가 못 씀 — 라이브 검증.
    for (const p of ['/tmp', '/var/tmp', '/run', '/var/run', '/var/cache']) {
      expect(config.HostConfig.Tmpfs[p]).toContain('rw');
      expect(config.HostConfig.Tmpfs[p]).toContain('mode=1777');
    }
    // nginx 계열이 사전 존재를 가정하는 경로 — 중첩 마운트 제공
    expect(config.HostConfig.Tmpfs['/var/cache/nginx']).toContain('mode=1777');
    // 포트 <1024 → NET_BIND_SERVICE
    expect(config.HostConfig.CapAdd).toContain('NET_BIND_SERVICE');
    // 리소스 쿼터: memoryMb 256 → 256*1024*1024, cpu '0.5' → 512 shares
    expect(config.HostConfig.Memory).toBe(256 * 1024 * 1024);
    expect(config.HostConfig.MemorySwap).toBe(256 * 1024 * 1024);
    expect(config.HostConfig.CpuShares).toBe(512);
  });

  it('이미지 미지정 시 기본 이미지를 사용한다', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    await provider.createInstance({ ...SPEC, image: undefined });
    const config = client.createdConfigs[0] as { Image: string };
    expect(config.Image).toBe('nginx:stable-alpine');
  });

  it('동일 이벤트+팀 인스턴스는 네트워크를 재사용하고, 다른 팀은 별도 네트워크를 가진다', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    await provider.createInstance({ ...SPEC, name: 'web-1' });
    await provider.createInstance({ ...SPEC, name: 'web-2' });
    await provider.createInstance({ ...SPEC, teamId: 'team-2', name: 'other' });

    expect(client.createdNetworks).toHaveLength(2);
    expect(client.createdNetworks[0]).toMatchObject({
      Name: 'flagstorm-ev-1-team-1',
      Driver: 'bridge',
      Labels: { 'flagstorm.event': 'ev-1', 'flagstorm.team': 'team-1' },
    });
    expect(client.createdNetworks[1]).toMatchObject({ Name: 'flagstorm-ev-1-team-2' });
  });

  it('생성 실패 시 원시 오류 대신 error 상태 핸들을 반환한다 (던지지 않음)', async () => {
    const client = new FakeDockerClient();
    client.failCreateWith = new Error('image pull failed');
    const provider = makeProvider(client);
    const handle = await provider.createInstance(SPEC);
    expect(handle.status).toBe('error');
    expect(handle.error).toContain('image pull failed');
  });

  it('시작 실패 시 생성된 컨테이너를 best-effort 정리하고 error 핸들을 반환한다', async () => {
    const client = new FakeDockerClient();
    const origCreate = client.createContainer.bind(client);
    // 컨테이너는 생성되지만 start가 실패하는 시나리오 (고아 컨테이너 방지 검증)
    client.createContainer = async (opts) => {
      const c = await origCreate(opts);
      c.start = async () => {
        throw new Error('start failed');
      };
      return c;
    };
    const provider = makeProvider(client);
    const handle = await provider.createInstance(SPEC);
    expect(handle.status).toBe('error');
    expect(handle.error).toContain('start failed');
    // 고아 컨테이너 방지: 생성된 컨테이너는 정리되어야 한다
    expect(client.containers.size).toBe(0);

    // 네트워크 슬롯 반환 후 재시도: 동일 팀의 재생성이 정상 동작한다
    client.createContainer = origCreate;
    const handle2 = await provider.createInstance(SPEC);
    expect(handle2.status).toBe('running');
    expect(client.containers.size).toBe(1);
  });

  it('M-5: 리소스 미지정 시 기본 상한(Memory 512MB, CpuShares 1024)을 적용한다', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    await provider.createInstance({
      eventId: 'ev-1',
      teamId: 'team-1',
      kind: 'ad_service',
      name: 'minimal',
    });
    const config = client.createdConfigs[0]!;
    const hostConfig = config.HostConfig as Record<string, unknown>;
    expect(hostConfig.Memory).toBe(512 * 1024 * 1024);
    expect(hostConfig.MemorySwap).toBe(512 * 1024 * 1024);
    expect(hostConfig.CpuShares).toBe(1024);
  });

  it('H-3: 데몬 조회 실패는 unavailable:true로 구분 반환한다 (서비스 down과 구분)', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    const result = await provider.healthCheck('missing-id');
    expect(result.ok).toBe(false);
    expect(result.unavailable).toBe(true);
  });
});

describe('DockerProvider.healthCheck', () => {
  it('이미지 내장 헬스체크(healthy)를 우선 사용한다', async () => {
    const client = new FakeDockerClient();
    const probe = vi.fn().mockResolvedValue({ ok: false });
    const provider = makeProvider(client, probe);
    const handle = await provider.createInstance(SPEC);
    client.containers.get(handle.id)!.healthStatus = 'healthy';

    const result = await provider.healthCheck(handle.id);
    expect(result.ok).toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });

  it('내장 헬스체크가 없으면 수동 프로브로 매핑된 호스트:포트 엔드포인트를 검사한다', async () => {
    const client = new FakeDockerClient();
    const probe = vi.fn().mockResolvedValue({ ok: true, status: 200, body: 'ok' });
    const provider = makeProvider(client, probe);
    const handle = await provider.createInstance(SPEC);

    const result = await provider.healthCheck(handle.id);
    expect(result.ok).toBe(true);
    expect(probe).toHaveBeenCalledWith('localhost:32768', SPEC.healthcheck);
  });

  it('컨테이너 조회 실패는 예외 대신 {ok:false}를 반환한다', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    const result = await provider.healthCheck('missing-id');
    expect(result.ok).toBe(false);
  });
});

describe('DockerProvider.lifecycle', () => {
  it('restartInstance는 컨테이너를 재시작하고 running 핸들을 반환한다', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    const handle = await provider.createInstance(SPEC);
    const container = client.containers.get(handle.id)!;

    // Docker 동적 호스트 포트는 매 시작마다 재할당된다 (실측 관측) —
    // 재시작 후 핸들은 새 inspect의 포트를 반영해야 한다 (캐시 구값 아님).
    container.hostPort = '32800';

    const restarted = await provider.restartInstance(handle.id);
    expect(container.restarted).toBe(1);
    expect(restarted.status).toBe('running');
    expect(restarted.id).toBe(handle.id);
    expect(restarted.endpoint).toBe('localhost:32800');
  });

  it('stopInstance는 컨테이너를 정지하고 stopped 핸들을 반환한다', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    const handle = await provider.createInstance(SPEC);
    const container = client.containers.get(handle.id)!;

    const stopped = await provider.stopInstance!(handle.id);
    expect(container.stopped).toBe(1);
    expect(stopped.status).toBe('stopped');
  });

  it('destroyInstance는 force remove하고 멱등이다', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    const handle = await provider.createInstance(SPEC);
    const container = client.containers.get(handle.id)!;

    await provider.destroyInstance(handle.id);
    expect(container.removed).toBe(1);
    await expect(provider.getInstance(handle.id)).resolves.toBeNull();
    // 없는 id도 정상 종료 (No such container → 멱등)
    await expect(provider.destroyInstance('gone-id')).resolves.toBeUndefined();
  });

  it('touchInstance는 lastAccessedAt을 갱신한다', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeDockerClient();
      const provider = makeProvider(client);
      const handle = await provider.createInstance(SPEC);
      const before = handle.lastAccessedAt;
      vi.setSystemTime(new Date(Date.now() + 60_000));
      await provider.touchInstance(handle.id);
      expect(handle.lastAccessedAt.getTime()).toBeGreaterThan(before.getTime());
    } finally {
      vi.useRealTimers();
    }
  });

  it('listInstances는 eventId/kind/status 필터로 핸들을 걸러낸다', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    await provider.createInstance({ ...SPEC, eventId: 'ev-a', teamId: 'team-a' });
    await provider.createInstance({ ...SPEC, eventId: 'ev-b', teamId: 'team-b', kind: 'range' });

    const evA = await provider.listInstances({ eventId: 'ev-a' });
    expect(evA).toHaveLength(1);
    expect(evA[0]!.spec.eventId).toBe('ev-a');

    const running = await provider.listInstances({ status: ['running'] });
    expect(running).toHaveLength(2);

    const kinds = await provider.listInstances({ kind: 'range' });
    expect(kinds).toHaveLength(1);
    expect(kinds[0]!.spec.kind).toBe('range');
  });
});

describe('DockerProvider 네트워크 격리 (fail-closed + 정리)', () => {
  it('ensureNetwork는 409 외 오류를 재던진다 — 실패는 error 핸들, 재시도 시 네트워크 생성', async () => {
    const client = new FakeDockerClient();
    client.failCreateNetworkWith = new Error('daemon unavailable');
    const provider = makeProvider(client);

    // 첫 시도: 네트워크 생성 실패 → 원시 오류가 핸들 error로 전파 (던지지 않음)
    const failed = await provider.createInstance(SPEC);
    expect(failed.status).toBe('error');
    expect(failed.error).toContain('daemon unavailable');

    // 실패는 seenNetworks에 기록되지 않는다 → 재시도 시 네트워크를 다시 생성
    client.failCreateNetworkWith = null;
    const retry = await provider.createInstance({ ...SPEC, name: 'web-retry' });
    expect(retry.status).toBe('running');
    expect(client.createdNetworks).toHaveLength(1);
    expect(client.createdNetworks[0]).toMatchObject({ Name: 'flagstorm-ev-1-team-1' });
  });

  it('409 statusCode "이미 존재"는 성공으로 취급한다 (멱등)', async () => {
    const client = new FakeDockerClient();
    const err = new Error('network with name flagstorm-ev-1-team-1 already exists');
    (err as Error & { statusCode?: number }).statusCode = 409;
    client.failCreateNetworkWith = err;
    const provider = makeProvider(client);

    const handle = await provider.createInstance(SPEC);
    expect(handle.status).toBe('running');
    // 컨테이너가 해당 팀 네트워크에 배치된다
    const config = client.createdConfigs[0] as { HostConfig: { NetworkMode: string } };
    expect(config.HostConfig.NetworkMode).toBe('flagstorm-ev-1-team-1');
  });

  it('statusCode 없이 "already exists" 메시지 일치도 성공으로 취급한다', async () => {
    const client = new FakeDockerClient();
    client.failCreateNetworkWith = new Error('network "flagstorm-ev-1-team-1" already exists');
    const provider = makeProvider(client);

    const handle = await provider.createInstance(SPEC);
    expect(handle.status).toBe('running');
    const config = client.createdConfigs[0] as { HostConfig: { NetworkMode: string } };
    expect(config.HostConfig.NetworkMode).toBe('flagstorm-ev-1-team-1');
  });

  it('마지막 인스턴스 destroy 시 팀별 네트워크를 삭제한다 — 다른 인스턴스가 있으면 유지', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    const a = await provider.createInstance({ ...SPEC, name: 'web-1' });
    const b = await provider.createInstance({ ...SPEC, name: 'web-2' });

    // 같은 팀 2개 인스턴스 — 첫 destroy에서는 네트워크 유지
    await provider.destroyInstance(a.id);
    expect(client.removedNetworks).toHaveLength(0);

    // 마지막 인스턴스 destroy → 네트워크 삭제
    await provider.destroyInstance(b.id);
    expect(client.removedNetworks).toEqual(['flagstorm-ev-1-team-1']);

    // 삭제 후 같은 팀 인스턴스 재생성 → 네트워크가 다시 생성된다
    const c = await provider.createInstance({ ...SPEC, name: 'web-3' });
    expect(c.status).toBe('running');
    expect(client.createdNetworks).toHaveLength(2);
  });

  it('다른 팀 인스턴스 destroy 시 해당 팀 네트워크만 삭제한다', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    const t1 = await provider.createInstance({ ...SPEC, teamId: 'team-x', name: 'x-1' });
    const t2 = await provider.createInstance({ ...SPEC, teamId: 'team-y', name: 'y-1' });

    await provider.destroyInstance(t1.id);
    expect(client.removedNetworks).toEqual(['flagstorm-ev-1-team-x']);

    await provider.destroyInstance(t2.id);
    expect(client.removedNetworks).toEqual([
      'flagstorm-ev-1-team-x',
      'flagstorm-ev-1-team-y',
    ]);
  });

  it('라벨 없는 컨테이너는 spec이 컨테이너 id로 폴백한다 (빈 식별자 아님)', async () => {
    const client = new FakeDockerClient();
    const provider = makeProvider(client);
    // 라벨 없이 컨테이너를 직접 만들고 getInstance로 복원 (스펙 유추 경로)
    const container = await client.createContainer({ Image: 'flagstorm/web:latest' });
    const handle = await provider.getInstance(container.Id ?? container.id!);
    expect(handle).not.toBeNull();
    expect(handle!.spec.eventId).toBe(container.id);
    expect(handle!.spec.teamId).toBe(container.id);
    expect(handle!.spec.name).toBe(container.id);
    // 모든 라벨 없는 컨테이너가 'flagstorm--' 단일 네트워크로 겹치지 않는다
    expect(handle!.spec.eventId).not.toBe('');
    expect(handle!.spec.teamId).not.toBe('');
  });
});

// ── 기본 클라이언트 경로 (의존성 주입 없음) ─────────────────────────
describe('DockerProvider 기본 클라이언트 경로 (dockerode 인스턴스화)', () => {
  // 결함 회귀: clientPromise가 dockerode의 기본 export(생성자 클래스)를
  // 그대로 해석하면 인스턴스 메서드(createNetwork/createContainer)를
  // 클래스에서 호출할 수 없어 모든 호출이 TypeError → error 핸들로 흐른다.
  // 프로덕션와이어링(index.ts)은 opts.docker를 주입하지 않으므로 이 경로가
  // 실제 기본 경로다 — 기존 피그 주입 테스트들은 이 결함을 놓쳤다.
  it('dockerode 기본 export를 인스턴스화해 사용한다 (클래스 그대로 아님)', async () => {
    // opts 없이 생성 — 기본 클라이언트(import('dockerode')) 경로
    const provider = new DockerProvider();
    const handle = await provider.createInstance({
      eventId: 'ev-default-client',
      teamId: 'team-default',
      kind: 'ad_service',
      name: 'default-client-web',
      image: 'flagstorm/web:latest',
      command: 'node server.js',
      ports: [{ internal: 8080, protocol: 'http' }],
      healthcheck: { type: 'http', path: '/health' },
    });

    // 결함 있으면 status 'error' + error 메시지 (예: "docker.createNetwork
    // is not a function") — 수정 후에는 목 클라이언트로 정상 생성된다.
    expect(handle.status).toBe('running');
    expect(handle.error).toBeUndefined();
    // 인스펙트 기반 엔드포인트 매핑 (동적 호스트 포트)
    expect(handle.endpoint).toBe('localhost:32777');
  });

  it('기본 클라이언트 경로에서도 헬스체크가 프로브로 매핑된다', async () => {
    const provider = new DockerProvider();
    const handle = await provider.createInstance({
      eventId: 'ev-default-hc',
      teamId: 'team-default',
      kind: 'challenge_service',
      name: 'hc-web',
    });
    expect(handle.status).not.toBe('error');
    // 목 컨테이너는 내장 헬스체크 상태가 없으므로 수동 프로브 경로 —
    // 예외 없이 {ok} 형태를 반환해야 한다 (프로브 실패는 ok:false로 흡수).
    const result = await provider.healthCheck(handle.id);
    expect(typeof result.ok).toBe('boolean');
  });
});