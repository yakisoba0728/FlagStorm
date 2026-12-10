/**
 * DockerRunnerProvider — dockerode 기반 RunnerProvider 구현 (프로덕션 기본값).
 *
 * 격리 정책 (research/03 §3.1/§3.3, NFR-3):
 * - 리소스 쿼터: CpuShares / Memory / MemorySwap (스왑 포함 상한).
 *   diskMb는 docker 표준 API가 강제하지 못한다 — 볼륨 쿼터는 오케스트레이션
 *   계층(컴포즈/스토리지 드라이버) 책임으로 문서화한다.
 * - 최소 권한: privileged=false, cap_drop=ALL, 포트 <1024이면 NET_BIND_SERVICE만 추가.
 * - 비루트 실행: User='65534:65534' (nobody UID:GID) — 기본 루트 실행 회피.
 * - 포크 폭주 방지: HostConfig.PidsLimit (기본 256).
 * - read-only rootfs (ReadonlyRootfs=true) — 쓰기 필요한 이미지는 볼륨 마운트로 대응.
 * - 재시작: RestartPolicy 'unless-stopped' (크래시 후 자동 재시작, FR-A6 자동 재시작).
 * - 네트워크: 팀별 사용자 정의 bridge 네트워크 (FR-A8 팀 간 격리).
 *   네이밍 `flagstorm-{eventId}-{teamId}`, 라벨로 이벤트/팀 추적. 더 강한 격리가
 *   필요하면 이벤트 전체를 한 네트워크로 묶는 방향(`flagstorm-{eventId}`)으로
 *   networkNameFor만 교체하면 된다.
 *
 * 네트워킹 (FR-A8, research §4.3): 팀별 네트워크는 프로바이더가 만들지 않고
 * 배포 계층(컴포즈/프록시)이 관리한다. 프로바이더는 동적 호스트 포트 할당과
 * `host:port` 엔드포인트 노출만 담당하며, 리버스 프록시가
 * `{team}.{eventDomain}` → 호스트:포트 매핑을 수행한다.
 *
 * 테스트 가능성: docker 클라이언트 팩토리 주입 가능 (`new DockerProvider({docker})`).
 * DockerClientLike 최소 인터페이스라 피그 클라이언트로 단위 테스트 가능하다.
 */
import { randomUUID } from 'node:crypto';
import type { ProviderKind } from '@flagstorm/shared';
import type {
  HealthProbeResult,
  InstanceFilter,
  InstanceHandle,
  InstanceSpec,
  RunnerProvider,
} from './types.js';
import { probeEndpoint } from './probe.js';

// ─────────────────────────────────────────────
// 최소 docker 클라이언트 계약 (피그 클라이언트로 단위 테스트 가능)
// ─────────────────────────────────────────────

/** 컨테이너 inspect의 프로바이더가 소비하는 최소 부분 */
export interface DockerInspectLike {
  Id?: string;
  State?: {
    Status?: string; // created | running | exited | paused | ...
    Health?: { Status?: string }; // healthy | starting | unhealthy
  };
  NetworkSettings?: {
    Ports?: Record<string, Array<{ HostPort?: string; HostIp?: string }> | null>;
  };
  Config?: { Labels?: Record<string, string> };
}

export interface DockerContainerLike {
  id?: string;
  inspect(): Promise<DockerInspectLike>;
  start(): Promise<unknown>;
  stop(): Promise<unknown>;
  restart?(): Promise<unknown>;
  remove(opts?: { force?: boolean }): Promise<unknown>;
}

export interface DockerListEntryLike {
  Id: string;
  Names?: string[];
  Labels?: Record<string, string>;
  State?: string;
}

/** 네트워크 생성 결과의 프로바이더가 소비하는 최소 부분 */
export interface DockerNetworkLike {
  id?: string;
  Name?: string;
}

/**
 * dockerode 인스턴스가 구조적으로 만족하는 최소 인터페이스.
 * 기본 팩토리는 `new Docker()`(dockerode)를 반환한다.
 */
export interface DockerClientLike {
  createContainer(opts: Record<string, unknown>): Promise<DockerContainerLike & { Id?: string }>;
  getContainer(id: string): DockerContainerLike;
  listContainers(opts?: Record<string, unknown>): Promise<DockerListEntryLike[]>;
  /** 팀별 격리 네트워크 생성 (이미 존재하는 경우 예외 — 호출측이 무시) */
  createNetwork(opts: Record<string, unknown>): Promise<DockerNetworkLike>;
}

export interface DockerProviderOptions {
  /** docker 클라이언트 (미지정 시 dockerode를 지연 로드) */
  docker?: DockerClientLike;
  /** 프로브 대상 호스트 (엔드포인트 표시용, 기본 'localhost') */
  host?: string;
  /** 이미지 기본값 (spec.image 미지정 시), 기본 'flagstorm/challenge:latest' */
  defaultImage?: string;
  /** 헬스체크 프로브 함수 주입 (테스트용) */
  probe?: (endpoint: string | undefined, hc?: InstanceSpec['healthcheck']) => Promise<HealthProbeResult>;
}

/** 비루트 실행 기본 계정 — nobody UID:GID (이미지에 계정이 없어도 docker가 허용) */
export const DEFAULT_CONTAINER_USER = '65534:65534';

/** 컨테이너당 최대 프로세스 수 — 포크 폭주 방지 */
export const DEFAULT_PIDS_LIMIT = 256;

/** 라벨 스킴 — listInstances 필터링과 운영 대시보드 그룹핑에 사용 */
export const LABEL_EVENT = 'flagstorm.event';
export const LABEL_TEAM = 'flagstorm.team';
export const LABEL_KIND = 'flagstorm.kind';
export const LABEL_INSTANCE = 'flagstorm.instance';

export class DockerProvider implements RunnerProvider {
  readonly kind: ProviderKind = 'docker';

  private readonly clientPromise: Promise<DockerClientLike>;
  private readonly host: string;
  private readonly defaultImage: string;
  private readonly probeFn: NonNullable<DockerProviderOptions['probe']>;
  /** 생성한 인스턴스의 로컬 캐시 (스펙/핸들 유지 — 재시작·리셋에 재사용) */
  private readonly registry = new Map<string, InstanceHandle>();
  /** 이미 생성(또는 시도)한 팀별 네트워크 — 이벤트당 1회만 생성 */
  private readonly seenNetworks = new Set<string>();

  constructor(opts: DockerProviderOptions = {}) {
    this.host = opts.host ?? 'localhost';
    this.defaultImage = opts.defaultImage ?? 'flagstorm/challenge:latest';
    this.probeFn = opts.probe ?? ((endpoint, hc) => probeEndpoint(endpoint, hc));
    this.clientPromise = opts.docker
      ? Promise.resolve(opts.docker)
      : import('dockerode').then((m) => m.default as unknown as DockerClientLike);
  }

  // ── RunnerProvider 구현 ─────────────────────────

  async createInstance(spec: InstanceSpec): Promise<InstanceHandle> {
    const id = randomUUID();
    const now = new Date();
    const base: InstanceHandle = {
      id,
      spec,
      status: 'pending',
      createdAt: now,
      lastAccessedAt: now,
    };
    try {
      const docker = await this.clientPromise;
      const network = await this.ensureNetwork(spec);
      const container = await docker.createContainer(this.buildContainerConfig(spec, network));
      await container.start();
      const inspect = await container.inspect().catch(() => null);
      const handle: InstanceHandle = {
        ...base,
        // 프로바이더 id는 컨테이너 id 우선 (운영 매핑), 없으면 지정 uuid
        id: container.id ?? inspect?.Id ?? id,
        status: 'running',
        endpoint: this.endpointFromInspect(inspect),
      };
      this.registry.set(handle.id, handle);
      return handle;
    } catch (err) {
      // 원시 docker 오류를 호출자에게 던지지 않는다 — error 상태 핸들 반환
      const handle: InstanceHandle = {
        ...base,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
      this.registry.set(handle.id, handle);
      return handle;
    }
  }

  async getInstance(id: string): Promise<InstanceHandle | null> {
    const cached = this.registry.get(id);
    if (cached) return cached;
    // 캐시 미스: docker에서 조회해 최소 핸들 복원
    try {
      const docker = await this.clientPromise;
      const container = docker.getContainer(id);
      const inspect = await container.inspect();
      const handle = this.handleFromInspect(id, inspect);
      this.registry.set(id, handle);
      return handle;
    } catch {
      return null;
    }
  }

  async listInstances(filter: InstanceFilter = {}): Promise<InstanceHandle[]> {
    try {
      const docker = await this.clientPromise;
      const entries = await docker.listContainers({
        all: true,
        filters: JSON.stringify(this.buildLabelFilters(filter)),
      });
      const out: InstanceHandle[] = [];
      for (const entry of entries) {
        const handle = this.registry.get(entry.Id);
        if (handle) {
          if (this.matchesFilter(handle, filter)) out.push(handle);
          continue;
        }
        // 캐시 미스 라벨 컨테이너: inspect로 복원 (개별 실패는 건너뜀)
        try {
          const inspect = await docker.getContainer(entry.Id).inspect();
          const spec = this.specFromInspect(entry, inspect);
          const restored: InstanceHandle = {
            id: entry.Id,
            spec,
            status: this.statusFromDockerState(inspect.State?.Status ?? entry.State),
            createdAt: new Date(),
            lastAccessedAt: new Date(),
            endpoint: this.endpointFromInspect(inspect),
          };
          this.registry.set(entry.Id, restored);
          if (this.matchesFilter(restored, filter)) out.push(restored);
        } catch {
          // 개별 컨테이너 복원 실패는 목록 전체를 실패시키지 않는다
        }
      }
      return out;
    } catch {
      // docker 목록 조회 실패: 캐시된 핸들로 폴백
      return [...this.registry.values()].filter((h) => this.matchesFilter(h, filter));
    }
  }

  async healthCheck(id: string): Promise<HealthProbeResult> {
    try {
      const docker = await this.clientPromise;
      const container = docker.getContainer(id);
      const inspect = await container.inspect();
      // 1) 이미지 내장 헬스체크가 있으면 우선 사용
      const dockerHealth = inspect.State?.Health?.Status;
      if (dockerHealth) {
        const ok = dockerHealth === 'healthy';
        return { ok, tcpConnected: undefined };
      }
      // 2) 수동 프로브: 캐시된 스펠의 헬스체크 설정 + 매핑 포트 엔드포인트
      const cached = this.registry.get(id);
      const healthcheck = cached?.spec.healthcheck;
      const endpoint =
        cached?.endpoint ?? this.endpointFromInspect(inspect, healthcheck);
      return this.probeFn(endpoint, healthcheck);
    } catch {
      return { ok: false };
    }
  }

  async restartInstance(id: string): Promise<InstanceHandle> {
    const existing = this.registry.get(id);
    try {
      const docker = await this.clientPromise;
      const container = docker.getContainer(id);
      if (container.restart) {
        await container.restart();
      } else {
        await container.stop().catch(() => undefined);
        await container.start();
      }
      const inspect = await container.inspect().catch(() => null);
      const handle: InstanceHandle = {
        ...(existing ?? this.placeholderHandle(id)),
        id,
        status: 'running',
        lastAccessedAt: new Date(),
        error: undefined,
        endpoint: existing?.endpoint ?? this.endpointFromInspect(inspect),
      };
      this.registry.set(id, handle);
      return handle;
    } catch (err) {
      const handle: InstanceHandle = {
        ...(existing ?? this.placeholderHandle(id)),
        id,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
      this.registry.set(id, handle);
      return handle;
    }
  }

  async stopInstance(id: string): Promise<InstanceHandle> {
    const existing = this.registry.get(id);
    try {
      const docker = await this.clientPromise;
      await docker.getContainer(id).stop();
      const handle: InstanceHandle = {
        ...(existing ?? this.placeholderHandle(id)),
        id,
        status: 'stopped',
      };
      this.registry.set(id, handle);
      return handle;
    } catch (err) {
      const handle: InstanceHandle = {
        ...(existing ?? this.placeholderHandle(id)),
        id,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
      this.registry.set(id, handle);
      return handle;
    }
  }

  async destroyInstance(id: string): Promise<void> {
    const cached = this.registry.get(id);
    if (cached) cached.status = 'destroyed';
    this.registry.delete(id);
    try {
      const docker = await this.clientPromise;
      await docker.getContainer(id).remove({ force: true });
    } catch (err) {
      // 멱등: 이미 없는 컨테이너는 정상 처리
      const message = err instanceof Error ? err.message : String(err);
      if (/no such|404|not found/i.test(message)) return;
      throw new Error(`DockerProvider.destroyInstance(${id}) 실패: ${message}`);
    }
  }

  async touchInstance(id: string): Promise<void> {
    const cached = this.registry.get(id);
    if (cached) cached.lastAccessedAt = new Date();
  }

  // ── 내부: 컨테이너 설정 구성 ─────────────────────────

  /**
   * 팀별 격리 네트워크 보장 (FR-A8, NFR-3): `flagstorm-{eventId}-{teamId}`.
   * 생성 실패(이미 존재 등)는 진행 — 네트워크 이름으로 재시도해도 동일 결과.
   */
  private async ensureNetwork(spec: InstanceSpec): Promise<string> {
    const name = this.networkNameFor(spec);
    if (this.seenNetworks.has(name)) return name;
    this.seenNetworks.add(name);
    try {
      const docker = await this.clientPromise;
      await docker.createNetwork({
        Name: name,
        Driver: 'bridge',
        Labels: {
          [LABEL_EVENT]: spec.eventId,
          [LABEL_TEAM]: spec.teamId,
        },
      });
    } catch {
      // 이미 존재하는 네트워크면 그대로 사용한다 (멱등)
    }
    return name;
  }

  /** 네트워크 이름: DNS-safe 소문자/하이픈 규약으로 정규화 */
  private networkNameFor(spec: InstanceSpec): string {
    const sanitize = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '')
        .slice(0, 40);
    return `flagstorm-${sanitize(spec.eventId)}-${sanitize(spec.teamId)}`;
  }

  /** 테스트 가능한 순수 설정 빌더 (피그 클라이언트로 검증 가능) */
  buildContainerConfig(spec: InstanceSpec, networkMode?: string): Record<string, unknown> {
    const image = spec.image ?? this.defaultImage;
    const ports = spec.ports ?? [];
    const resources = spec.resources ?? {};

    const exposedPorts: Record<string, Record<string, unknown>> = {};
    const portBindings: Record<string, Array<{ HostPort: string }>> = {};
    for (const p of ports) {
      const proto = p.protocol === 'udp' ? 'udp' : 'tcp';
      const key = `${p.internal}/${proto}`;
      exposedPorts[key] = {};
      // HostPort '' → docker 자동 할당 (동적 포트, 연구 §4.3 포트 스킴 회피)
      portBindings[key] = [{ HostPort: '' }];
    }

    const env = Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${v}`);

    const capAdd: string[] = [];
    if (ports.some((p) => p.internal < 1024)) capAdd.push('NET_BIND_SERVICE');

    const memoryBytes = resources.memoryMb ? resources.memoryMb * 1024 * 1024 : undefined;
    const cpuShares = parseCpuShares(resources.cpu);

    const hostConfig: Record<string, unknown> = {
      RestartPolicy: { Name: 'unless-stopped' },
      PortBindings: portBindings,
      CapDrop: ['ALL'],
      Privileged: false,
      ReadonlyRootfs: true,
      // 포크 폭주 방지 (NFR-3)
      PidsLimit: DEFAULT_PIDS_LIMIT,
      // 팀별 격리 네트워크 (FR-A8) — 미지정 시 기본 bridge
      NetworkMode: networkMode ?? 'bridge',
    };
    if (capAdd.length > 0) hostConfig.CapAdd = capAdd;
    if (memoryBytes !== undefined) {
      hostConfig.Memory = memoryBytes;
      // 스왑 포함 상한 (MemorySwap == Memory면 스왑 사용 불가)
      hostConfig.MemorySwap = memoryBytes;
    }
    if (cpuShares !== undefined) hostConfig.CpuShares = cpuShares;

    return {
      Image: image,
      // 비루트 실행 (nobody UID:GID) — 기본 루트 실행 회피 (NFR-3)
      User: DEFAULT_CONTAINER_USER,
      Labels: {
        [LABEL_EVENT]: spec.eventId,
        [LABEL_TEAM]: spec.teamId,
        [LABEL_KIND]: spec.kind,
        [LABEL_INSTANCE]: spec.name,
      },
      ...(spec.command ? { Cmd: ['sh', '-c', spec.command] } : {}),
      ...(ports.length > 0 ? { ExposedPorts: exposedPorts } : {}),
      ...(env.length > 0 ? { Env: env } : {}),
      HostConfig: hostConfig,
    };
  }

  private buildLabelFilters(filter: InstanceFilter): Record<string, string[]> {
    const labels: Record<string, string[]> = {};
    if (filter.eventId) labels[LABEL_EVENT] = [filter.eventId];
    if (filter.teamId) labels[LABEL_TEAM] = [filter.teamId];
    if (filter.kind) labels[LABEL_KIND] = [filter.kind];
    return labels;
  }

  private matchesFilter(handle: InstanceHandle, filter: InstanceFilter): boolean {
    if (filter.eventId && handle.spec.eventId !== filter.eventId) return false;
    if (filter.teamId && handle.spec.teamId !== filter.teamId) return false;
    if (filter.kind && handle.spec.kind !== filter.kind) return false;
    if (filter.status && !filter.status.includes(handle.status)) return false;
    return true;
  }

  private endpointFromInspect(
    inspect: DockerInspectLike | null,
    _healthcheck?: InstanceSpec['healthcheck'],
  ): string | undefined {
    const ports = inspect?.NetworkSettings?.Ports;
    if (!ports) return undefined;
    for (const bindings of Object.values(ports)) {
      const first = bindings?.[0];
      if (first?.HostPort) return `${this.host}:${first.HostPort}`;
    }
    return undefined;
  }

  private statusFromDockerState(state: string | undefined): InstanceHandle['status'] {
    switch (state) {
      case 'running':
        return 'running';
      case 'created':
        return 'pending';
      case 'exited':
      case 'paused':
      case 'dead':
        return 'stopped';
      default:
        return 'error';
    }
  }

  private handleFromInspect(id: string, inspect: DockerInspectLike): InstanceHandle {
    const labels = inspect.Config?.Labels ?? {};
    const now = new Date();
    return {
      id,
      spec: this.specFromInspect({ Id: id, Labels: labels }, inspect),
      status: this.statusFromDockerState(inspect.State?.Status),
      createdAt: now,
      lastAccessedAt: now,
      endpoint: this.endpointFromInspect(inspect),
    };
  }

  private specFromInspect(entry: DockerListEntryLike, inspect: DockerInspectLike): InstanceSpec {
    const labels = { ...(entry.Labels ?? {}), ...(inspect.Config?.Labels ?? {}) };
    return {
      eventId: labels[LABEL_EVENT] ?? '',
      teamId: labels[LABEL_TEAM] ?? '',
      kind: (labels[LABEL_KIND] as InstanceSpec['kind']) ?? 'challenge_service',
      name: labels[LABEL_INSTANCE] ?? entry.Names?.[0]?.replace(/^\//, '') ?? entry.Id,
    };
  }

  private placeholderHandle(id: string): InstanceHandle {
    const now = new Date();
    return {
      id,
      spec: { eventId: '', teamId: '', kind: 'challenge_service', name: id },
      status: 'pending',
      createdAt: now,
      lastAccessedAt: now,
    };
  }
}

/** cpu 문자열 → CpuShares (예: '0.5'→512, '2'→2048, '512'→512). 파싱 불가시 undefined */
function parseCpuShares(cpu: string | undefined): number | undefined {
  if (!cpu) return undefined;
  const n = Number(cpu);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  // 소수(코어 비율)로 추정되는 값은 1024 기준 shares로 환산
  if (n < 1) return Math.round(n * 1024);
  // 1 이상: 코어 수로 보고 shares 환산 (docker 기본 코어당 1024)
  return Math.round(n * 1024);
}