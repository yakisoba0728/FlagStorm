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
 * - read-only rootfs (ReadonlyRootfs=true) — 쓰기 경로는 tmpfs 마운트로 확보
 *   (/tmp, /var/tmp, /run, /var/run, /var/cache — 이미지 무관 일반 경로).
 *   tmpfs 페이지는 컨테이너 메모리 한도에 포함되므로 크기를 보수적으로 설정.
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
  InstanceSnapshot,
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
  /**
   * 컨테이너 → 이미지 커밋 (M5 레인지 스냅샷). 선택 — 미구현 시
   * snapshotInstance는 메타데이터 전용 스냅샷으로 폴백한다.
   */
  commit?(opts?: Record<string, unknown>): Promise<{ Id?: string }>;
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
  /**
   * 팀별 격리 네트워크 생성. 이미 존재하면 409(statusCode) 또는
   * 'already exists' 메시지 오류가 던져진다 — 프로바이더는 이 둘을
   * 성공(멱등)으로 취급하고 나머지 오류는 그대로 전파한다 (fail-closed).
   */
  createNetwork(opts: Record<string, unknown>): Promise<DockerNetworkLike>;
  /** 네트워크 삭제 — 마지막 인스턴스 destroy 시 팀별 네트워크 정리용 */
  removeNetwork(nameOrId: string): Promise<unknown>;
  /**
   * 이미지 풀 — dockerode v5 최상위 `pull(repoTag)`. Promise<응답 스트림>을
   * 반환한다(HTTP 응답 도착 시 resolve; 풀 완료 대기는 호출자 책임 —
   * followProgress와 조합). 주의: dockerode v5의 Image 객체에는 pull()이
   * 없다(v4 이전 API) — getImage().pull()는 동작하지 않는다.
   */
  pull(repoTag: string): Promise<unknown>;
  /**
   * 풀/빌드 스트림 완료 대기 — dockerode `followProgress(stream, onFinished)`.
   * 스트림 종료 시 onFinished(err, output) 호출. 풀 완료를 기다리지 않으면
   * createContainer가 진행 중 풀과 경쟁해 "No such image"로 실패한다.
   */
  followProgress(
    stream: unknown,
    onFinished: (err: unknown, output?: unknown) => void,
  ): void;
}

export interface DockerProviderOptions {
  /** docker 클라이언트 (미지정 시 dockerode를 지연 로드) */
  docker?: DockerClientLike;
  /** 프로브 대상 호스트 (엔드포인트 표시용, 기본 'localhost') */
  host?: string;
  /**
   * 이미지 기본값 (spec.image 미지정 시). 기본 'nginx:stable-alpine' —
   * 실존 이미지라 기본 설정만으로 인스턴스가 뜬다 (HTTP :80 서비스).
   * 챌린지 이미지 관례(flagstorm/challenge:latest)는 오버라이드로 지정.
   */
  defaultImage?: string;
  /** 헬스체크 프로브 함수 주입 (테스트용) */
  probe?: (endpoint: string | undefined, hc?: InstanceSpec['healthcheck']) => Promise<HealthProbeResult>;
  /**
   * 선택 레지스트리 allowlist (SSRF 강화 — 보안 리뷰 대응). 지정 시 이미지
   * 참조의 레지스트리 호스트(첫 `/` 앞의 `domain[:port]`)가 목록에 있어야
   * 한다. 레지스트리 호스트 없는 참조(Docker Hub 공식/사용자 이미지, 예
   * `nginx`, `acme/web`)는 항상 허용 — Docker Hub가 기본 레지스트리라
   * syntax 검증(IMAGE_REF_PATTERN)만으로 충분하다. 미지정 시에는 구문
   * 검증만 수행하며 호스트 제한은 운영 정책(docs/operations.md)으로 한다.
   */
  allowedRegistries?: string[];
}

/** 비루트 실행 기본 계정 — nobody UID:GID (이미지에 계정이 없어도 docker가 허용) */
export const DEFAULT_CONTAINER_USER = '65534:65534';

/** 컨테이너당 최대 프로세스 수 — 포크 폭주 방지 */
export const DEFAULT_PIDS_LIMIT = 256;

/**
 * M-5 (security): spec.resources 미지정 시 적용되는 기본 상한 —
 * 상한 없이는 폭주하는 challenge 컨테이너가 호스트 메모리를 고갈시켜
 * 크로스팀 DoS를 만든다. 운영자는 spec.resources로 오버라이드한다.
 */
export const DEFAULT_MEMORY_MB = 512;
/** 기본 CPU shares (docker 기본값: 코어 1개당 1024) */
export const DEFAULT_CPU_SHARES = 1024;

/**
 * 이미지 풀 최대 대기 (best-effort — 타임아웃 시 createContainer가 계속되고
 * 이미지 부재를 보고한다, 풀 행시가 인스턴스 생성을 막지 않음). 보안 리뷰:
 * attacker-influenced 네트워크 대기의 bounded await (가용성).
 */
export const IMAGE_PULL_TIMEOUT_MS = 120_000;

/**
 * Docker 이미지 참조 패턴 — 이미지 풀(docker.pull) 전 spec.image(운영자
 * 입력)의 구문을 검증한다. name[:tag][@digest] 커버 — 영숫자/점/언더스코어/
 * 슬래시/하이픈 허용, 공백·쿼트·셸 메문자 거부.
 *
 * 주의: 이 패턴은 구문 검증만 수행하며 레지스트리 호스트(예 `evil.io/img`)를
 * 제한하지 않는다. 호스트 제한이 필요하면 DockerProviderOptions의
 * allowedRegistries allowlist를 사용한다 (미지정 시 호스트 허용은 운영
 * 정책 — docs/operations.md).
 */
export const IMAGE_REF_PATTERN =
  /^[A-Za-z0-9._\/-]+(:[0-9]+)?(\/[A-Za-z0-9._-]+)*(:[A-Za-z0-9._-]+)?(@[A-Za-z0-9._:+-]+)?$/;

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
  /** 선택 레지스트리 allowlist (SSRF 강화) — 미지정 시 구문 검증만 수행 */
  private readonly allowedRegistries: string[] | null;
  /** 생성한 인스턴스의 로컬 캐시 (스펙/핸들 유지 — 재시작·리셋에 재사용) */
  private readonly registry = new Map<string, InstanceHandle>();
  /** 생성이 확인된 팀별 네트워크 — 이벤트당 1회만 생성 (실패 시 기록하지 않음) */
  private readonly seenNetworks = new Set<string>();
  /** 네트워크별 사용 중 인스턴스 수 — 마지막 인스턴스 destroy 시 네트워크 정리 */
  private readonly networkInstanceCounts = new Map<string, number>();

  constructor(opts: DockerProviderOptions = {}) {
    this.host = opts.host ?? 'localhost';
    this.defaultImage = opts.defaultImage ?? 'nginx:stable-alpine';
    this.probeFn = opts.probe ?? ((endpoint, hc) => probeEndpoint(endpoint, hc));
    // 빈 배열은 "허용 없음"이 아닌 "미지정"으로 취급 (구문 검증만 수행)
    this.allowedRegistries =
      opts.allowedRegistries && opts.allowedRegistries.length > 0
        ? [...opts.allowedRegistries]
        : null;
    this.clientPromise = opts.docker
      ? Promise.resolve(opts.docker)
      : // 기본 클라이언트 경로: dockerode의 기본 export는 클래스이므로
        // 인스턴스화해야 한다 (그대로 쓰면 프로토타입 메서드 호출이
        // TypeError — createContainer/createNetwork 등이 클래스 객체에
        // 없다). 프로덕션 와이어링(index.ts)은 opts.docker를 주입하지
        // 않으므로 이 경로가 실제 기본 경로다.
        import('dockerode').then((m) => {
          const DockerCtor = m.default as unknown as new () => DockerClientLike;
          return new DockerCtor();
        });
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
      // 이미지 참조 검증을 ensureNetwork 앞에 둔다 — 보안 리뷰 (리소스 누수):
      // ensureNetwork가 networkInstanceCounts를 증가시키므로, 검증 throw가
      // 그 이후면 슬롯 해제(releaseNetworkSlot) 없이 새어 나간다. 먼저
      // 검증하면 실패 시 슬롯 미증가 → 누수 없음.
      const image = spec.image ?? this.defaultImage;
      if (!IMAGE_REF_PATTERN.test(image)) {
        // 로그 인젝션 대응: 원시 이미지명의 제어문자(줄바꿈/탭/NULL 등)를
        // 압축한 뒤 에러 메시지에 삽입한다 — 메시지는 핸들 error 필드를
        // 통해 로그/API 응답으로 흐를 수 있다 (보안 리뷰: 로그 인젝션).
        const safe = image.replace(/[\x00-\x1f\x7f]/g, '_').slice(0, 120);
        throw new Error(`Invalid Docker image reference: ${safe}`);
      }
      // SSRF 강화: allowlist 지정 시 레지스트리 호스트가 목록에 있어야 한다
      // (DockerProviderOptions.allowedRegistries). Docker 구문상 레지스트리
      // 호스트는 첫 `/` 앞의 도메인만 가능하다 — `/` 없는 참조는 모두
      // Docker Hub 이미지(예 `nginx:1.25`)로 보고 항상 허용한다.
      if (this.allowedRegistries) {
        const slash = image.indexOf('/');
        if (slash > 0) {
          const registry = image.slice(0, slash);
          const hasRegistryHost =
            registry.includes('.') || registry.includes(':') || registry === 'localhost';
          if (hasRegistryHost && !this.allowedRegistries.includes(registry)) {
            const safeRegistry = registry.replace(/[\x00-\x1f\x7f]/g, '_').slice(0, 120);
            throw new Error(`Docker image registry not in allowlist: ${safeRegistry}`);
          }
        }
      }
      const network = await this.ensureNetwork(spec);
      // 이미지 보장 (멱등, best-effort): dockerode createContainer는 미존재
      // 이미지를 auto-pull하지 않는다 (Engine API 동작) — CI 등 신규 러너에서
      // 이미지 미캐시 시 "No such image"로 생성 실패한다. 명시적으로 풀한다
      // (캐시된 이미지는 데몬 no-op — 즉시 resolve).
      // dockerode v5: 최상위 pull(repoTag)가 응답 스트림을 반환하므로
      // followProgress로 풀 완료까지 기다린다 — 진행 중 풀과 createContainer가
      // 경쟁하면 "No such image"로 실패하기 때문.
      // 보안 리뷰 대응: 풀에 타임아웃 (가용성 — 풀 행시가 인스턴스 생성을
      // 막지 않음); 실패는 warn 로그 (best-effort — 이미지 부재는
      // createContainer가 명확히 보고, 인스턴스 실패로 전파하지 않음).
      // 리소스 회수 (보안 리뷰): 타임아웃/실패 시 진행 중 풀 스트림을
      // destroy한다 — 미회수 시 버퍼/소켓이 누적된다. 동시 풀 수는 인스턴스
      // 생성 요청(레이트 리밋 적용)에 1:1로 묶이므로 별도 cap은 두지 않는다.
      let pullStream: { destroy?: () => void } | undefined;
      let settled = false;
      const destroyPullStream = () => {
        if (pullStream && typeof pullStream.destroy === 'function') {
          try {
            pullStream.destroy();
          } catch {
            // best-effort — 정리 실패가 원본 오류를 가리지 않는다
          }
        }
      };
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          docker
            .pull(image)
            .then((stream: unknown) => {
              pullStream = stream as { destroy?: () => void };
              if (settled) {
                // 타임아웃으로 이미 종료된 후 도착한 스트림 — 폐기해 회수
                destroyPullStream();
                return;
              }
              docker.followProgress(stream, (err: unknown) => {
                settled = true;
                if (err) reject(err);
                else resolve();
              });
            })
            .catch((err: unknown) => {
              if (!settled) {
                settled = true;
                reject(err);
              }
            });
        }),
        new Promise((_, reject) =>
          setTimeout(() => {
            settled = true;
            reject(
              new Error(`image pull timeout after ${IMAGE_PULL_TIMEOUT_MS}ms`),
            );
          }, IMAGE_PULL_TIMEOUT_MS).unref(),
        ),
      ]).catch((err: unknown) => {
        // 타임아웃/풀 실패: 진행 중 스트림을 폐기해 메모리/소켓을 회수한다
        destroyPullStream();
        // 로그 인젝션 대응: 원시 데몬 메시지의 제어문자를 압축 + 절단
        const msg = (err instanceof Error ? err.message : String(err))
          .replace(/[\x00-\x1f]+/g, ' ')
          .trim()
          .slice(0, 200);
        console.warn(`[docker] image pull failed/timeout (${image}): ${msg}`);
      });
      let container: DockerContainerLike & { Id?: string } | undefined;
      try {
        container = await docker.createContainer(this.buildContainerConfig(spec, network));
        await container.start();
      } catch (err) {
        // 고아 자원 방지: 생성된 컨테이너가 있으면 best-effort 정리하고
        // 네트워크 슬롯을 반환한다 (ensureNetwork가 증가시킨 카운트).
        // 정리 실패가 원본 오류를 가리지 않는다.
        if (container) {
          await container.remove({ force: true }).catch(() => undefined);
        }
        this.releaseNetworkSlot(network);
        throw err;
      }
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
      const message = err instanceof Error ? err.message : String(err);
      // 관측성: 인스턴스 생성 실패 근본 원인을 서버 로그에 남긴다 (디버깅).
      // 보안 리뷰 (로그 인젝션/민감 데이터): 로깅 전 sanitation — 제어문자
      // (줄바꿈/탭/NULL 등)를 공백으로 압축 + 200자 절단으로 원시 daemon
      // 메시지가 로그를 주입하거나 장문 민감 데이터(spec.env 등)를 유출하지
      // 않게 한다. 핸들에는 원본 메시지 보존 (내부 사용).
      const safe = message
        .replace(/[\r\n\x00-\x1f]+/g, ' ')
        .trim()
        .slice(0, 200);
      console.error(`[docker] instance creation failed: ${safe}`);
      const handle: InstanceHandle = {
        ...base,
        status: 'error',
        error: message,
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
      // H-3: 데몬 호출 실패(인스펙트 불가 등)는 "평가 불가" — 서비스
      // unhealthy(ok:false)와 구분한다. 워커가 이 결과를 채점에 반영하면
      // 데몬 장애가 팀 실수로 채점된다.
      return { ok: false, unavailable: true };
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
        // 동적 호스트 포트(HostPort:'')는 매 시작마다 재할당된다 (실측:
        // 생성 33029 → restart 33030 → stop/start 33031). 캐시된 구 엔드
        // 포인트를 우선하면 재시작 후 환경 뷰가 stale 포트를 노출한다 —
        // 새 inspect에서 항상 파생하고, inspect 실패 시에만 캐시 폴백.
        endpoint: this.endpointFromInspect(inspect) ?? existing?.endpoint,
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
      // 멱등: 이미 없는 컨테이너는 정상 처리 — 네트워크 정리는 계속 진행
      const message = err instanceof Error ? err.message : String(err);
      if (!/no such|404|not found/i.test(message)) {
        throw new Error(`DockerProvider.destroyInstance(${id}) 실패: ${message}`);
      }
    }
    // FR-A8: 해당 팀/이벤트의 마지막 인스턴스가 사라지면 격리 네트워크도 정리
    await this.maybeRemoveNetwork(cached);
  }

  /**
   * 네트워크에 남아 있는 인스턴스가 없으면 팀별 네트워크를 삭제한다 (FR-A8).
   * best-effort — 정리 실패가 destroy 실패로 번지지 않는다. 다음 ensureNetwork가
   * 같은 이름으로 재생성하므로 유실되어도 격리 보장은 유지된다.
   */
  private async maybeRemoveNetwork(cached: InstanceHandle | undefined): Promise<void> {
    if (!cached) return;
    const name = this.networkNameFor(cached.spec);
    const remaining = (this.networkInstanceCounts.get(name) ?? 0) - 1;
    if (remaining > 0) {
      this.networkInstanceCounts.set(name, remaining);
      return;
    }
    this.networkInstanceCounts.delete(name);
    this.seenNetworks.delete(name);
    try {
      const docker = await this.clientPromise;
      await docker.removeNetwork(name);
    } catch {
      // 네트워크 정리 실패는 destroy를 실패시키지 않는다 — 다음 생성 시 재사용/재생성
    }
  }

  async touchInstance(id: string): Promise<void> {
    const cached = this.registry.get(id);
    if (cached) cached.lastAccessedAt = new Date();
  }

  /**
   * 생성 실패 경로용 네트워크 슬롯 반환 (createInstance의 내부 catch에서 호출).
   * ensureNetwork가 증가시킨 카운트를 1 감소시킨다. seenNetworks는 유지한다 —
   * 네트워크는 여전히 docker에 존재하며 다음 생성 시 재사용된다.
   */
  private releaseNetworkSlot(name: string): void {
    const remaining = (this.networkInstanceCounts.get(name) ?? 0) - 1;
    if (remaining > 0) {
      this.networkInstanceCounts.set(name, remaining);
    } else {
      this.networkInstanceCounts.delete(name);
    }
  }

  /**
   * 인스턴스 스냅샷 (M5 레인지 FR-C2, plan §3.1.2).
   * docker: container.commit() → 이미지 `flagstorm/snapshot:{instanceId}:{ts}`
   * 계열 참조. 커밋 실패(데몬 오류, commit 미지원 피그 등)는 예외 대신
   * 메타데이터 전용 스냅샷으로 폴백한다 (RunnerProvider 오류 정책).
   * 스냅샷으로의 리셋은 호출자가 ref/metadata의 스펙에서 인스턴스를
   * 재생성하는 방식으로 수행된다 (InstanceManager.resetInstance와 동일 패턴).
   */
  async snapshotInstance(id: string): Promise<InstanceSnapshot> {
    const ts = Date.now();
    const tag = `${sanitizeTag(id)}-${ts}`;
    const spec = this.registry.get(id)?.spec ?? null;
    try {
      const docker = await this.clientPromise;
      const container = docker.getContainer(id);
      const committed = container.commit
        ? await container.commit({ repo: 'flagstorm/snapshot', tag })
        : null;
      return {
        ref: committed ? `flagstorm/snapshot:${tag}` : `snapshot:${id}:${ts}`,
        metadata: {
          provider: this.kind,
          instanceId: id,
          image: committed?.Id ?? null,
          spec,
          capturedAt: new Date(ts).toISOString(),
          committed: Boolean(committed?.Id),
        },
      };
    } catch {
      // 원시 docker 오류를 호출자에게 던지지 않는다 — 메타데이터 전용 스냅샷
      return {
        ref: `snapshot:${id}:${ts}`,
        metadata: {
          provider: this.kind,
          instanceId: id,
          image: null,
          spec,
          capturedAt: new Date(ts).toISOString(),
          committed: false,
        },
      };
    }
  }

  // ── 내부: 컨테이너 설정 구성 ─────────────────────────

  /**
   * 팀별 격리 네트워크 보장 (FR-A8, NFR-3): `flagstorm-{eventId}-{teamId}`.
   * Fail-closed: "이미 존재" case(409 또는 메시지 일치)만 성공으로 취급하고,
   * 나머지 생성 실패는 재던진다 — 격리가 조용히 우회되지 않게 한다.
   * seenNetworks는 성공이 확인된 후에만 기록하며, 네트워크별 인스턴스 수를
   * 추적한다 (마지막 인스턴스 destroy 시 네트워크 정리 — destroyInstance).
   */
  private async ensureNetwork(spec: InstanceSpec): Promise<string> {
    const name = this.networkNameFor(spec);
    if (!this.seenNetworks.has(name)) {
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
      } catch (err) {
        // 멱등: "이미 존재" → 기존 네트워크를 그대로 사용. 그 외는 fail-closed로 재던진다.
        if (!isAlreadyExistsError(err)) throw err;
      }
      // 성공 확인(생성 성공 또는 already-exists) 후에만 기록
      this.seenNetworks.add(name);
    }
    // 네트워크별 인스턴스 수 추적 — 마지막 인스턴스 destroy 시 정리된다
    this.networkInstanceCounts.set(
      name,
      (this.networkInstanceCounts.get(name) ?? 0) + 1,
    );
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

    // M-5 (security): 미지정 리소스에도 기본 상한을 적용한다 — 메모리 상한
    // 없는 컨테이너의 호스트 고갈(크로스팀 DoS) 방지. spec.resources로 오버라이드.
    const memoryBytes = (resources.memoryMb ?? DEFAULT_MEMORY_MB) * 1024 * 1024;
    const cpuShares = parseCpuShares(resources.cpu) ?? DEFAULT_CPU_SHARES;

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
      // 메모리 상한 (M-5) — 스왑 포함 (MemorySwap == Memory면 스왑 사용 불가)
      Memory: memoryBytes,
      MemorySwap: memoryBytes,
      // CPU share 할당 (M-5 기본 1024 = 코어 1개)
      CpuShares: cpuShares,
      // read-only rootfs에서 쓰기 가능한 일반 경로 (tmpfs) — 이미지별 쓰기
      // 경로가 없어도 기동 가능하게 한다. 모드 확인: docker tmpfs 기본 마운트는
      // root:root 755라 비루트 컨테이너가 쓰지 못한다 — mode=1777로 월드라이트.
      // noexec는 넣지 않는다 — 대회 코드는 /tmp 등에서 실행 파일을 만들어야 한다.
      // /var/cache/nginx: nginx 계열 이미지가 사전 존재를 가정하는 경로 —
      // tmpfs가 비우므로 마운트 지점을 명시적으로 제공한다 (중첩 마운트).
      Tmpfs: {
        '/tmp': 'rw,nosuid,nodev,size=256m,mode=1777',
        '/var/tmp': 'rw,nosuid,nodev,size=128m,mode=1777',
        '/run': 'rw,nosuid,nodev,size=16m,mode=1777',
        '/var/run': 'rw,nosuid,nodev,size=16m,mode=1777',
        '/var/cache': 'rw,nosuid,nodev,size=64m,mode=1777',
        '/var/cache/nginx': 'rw,nosuid,nodev,size=64m,mode=1777',
      },
    };
    if (capAdd.length > 0) hostConfig.CapAdd = capAdd;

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
    // 라벨 없는 컨테이너 폴백: 인스턴스 이름 → 컨테이너 이름 → 컨테이너 id.
    // (모든 라벨 없는 컨테이너가 'flagstorm--' 단일 네트워크로 겹치는 것을 막는다)
    const instanceId =
      labels[LABEL_INSTANCE] ??
      entry.Names?.[0]?.replace(/^\//, '') ??
      entry.Id ??
      inspect.Id ??
      'instance';
    return {
      eventId: labels[LABEL_EVENT] || instanceId,
      teamId: labels[LABEL_TEAM] || instanceId,
      kind: (labels[LABEL_KIND] as InstanceSpec['kind']) ?? 'challenge_service',
      name: instanceId,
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

/**
 * Docker "이미 존재" 오류 판별 — 멱등 생성(ensureNetwork)의 기대 오류.
 * 409 statusCode(dockerode 오류) 또는 메시지 'already exists' 일치.
 * 그 외 오류는 호출측이 fail-closed로 재던진다.
 */
function isAlreadyExistsError(err: unknown): boolean {
  const e = err as { statusCode?: number; message?: string } | null;
  if (e?.statusCode === 409) return true;
  return /already exists/i.test(e?.message ?? '');
}

/** 인스턴스 id → docker 태그 안전 문자열 ([a-zA-Z0-9_.-], 영숫자로 시작) */
function sanitizeTag(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^[-.]+/, '');
  return cleaned.length > 0 ? cleaned : 'instance';
}

/** cpu 문자열 → CpuShares (예: '0.5'→512, '2'→2048, '512'→512). 파싱 불가시 undefined */
function parseCpuShares(cpu: string | undefined): number | undefined {
  if (!cpu) return undefined;
  const n = Number(cpu);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  // 소수(코어 비율)와 정수(코어 수) 모두 동일 규칙: 코어당 1024 shares (docker 기본)
  return Math.round(n * 1024);
}