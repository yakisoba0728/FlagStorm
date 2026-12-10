/**
 * RunnerProvider 추상화 — 프로바이더별 실행 메커니즘을 구현 디테일로 만든다
 * (research/03-architecture-patterns.md §3.2).
 *
 * 두 개의 신뢰 도메인(저작물 코드 / 참가자 트래픽)을 모두 지원하는 좁은 계약:
 * - `docker` 프로바이더: 컨테이너(namespaces+cgroups), 프로덕션 기본값.
 * - `local` 프로바이더: 자식 프로세스, dev/CI용 (Docker 데몬 불필요).
 *
 * 인스턴스 모델 (research §3, FR-A7):
 * - 지연 생성(lazy create-on-first-access): InstanceManager.ensureInstance가 담당.
 * - 아이들 TTL 회수: idleStopMin 후 정지, destroyHr 후 폐기 (TtlReclaimWorker).
 * - 명시적 리셋: destroy + recreate, 감사 이벤트로 기록 (InstanceManager.resetInstance).
 */
import type { HealthCheckConfig, InstanceKind, ProviderKind } from '@flagstorm/shared';

// ─────────────────────────────────────────────
// 계약 타입
// ─────────────────────────────────────────────

export interface InstanceSpec {
  eventId: string;
  teamId: string;
  kind: InstanceKind;
  /** 인스턴스 라벨 (docker label / local 메타데이터) */
  name: string;
  /** 컨테이너 이미지 (docker 프로바이더). 미지정 시 프로바이더 기본 이미지 */
  image?: string;
  /** 실행 명령 (local: 쉘 명령, docker: 컨테이너 Cmd) */
  command?: string;
  ports?: Array<{ internal: number; protocol: 'tcp' | 'udp' | 'http' }>;
  healthcheck?: HealthCheckConfig;
  resources?: { cpu?: string; memoryMb?: number; diskMb?: number };
  env?: Record<string, string>;
  /** challenge/service/hill 연결 id */
  refId?: string;
}

export interface InstanceHandle {
  /** 프로바이더 할당 id (docker: 컨테이너 id, local: 생성 uuid) */
  id: string;
  spec: InstanceSpec;
  status: 'pending' | 'running' | 'stopped' | 'destroyed' | 'error';
  createdAt: Date;
  lastAccessedAt: Date;
  /** 참가자 접근 엔드포인트 — `host:port` 또는 URL.
   *  호스트 기반 라우팅({team}.{eventDomain})은 리버스 프록시가 담당하며,
   *  프로바이더는 호스트:포트만 노출한다 (research §4.3). */
  endpoint?: string;
  /** 생성/시작 실패 시 원인 (status='error'일 때 설정, 원시 프로바이더 오류 아님) */
  error?: string;
  /** local 프로바이더: 자식 프로세스 pid (테스트/운영 관찰용, 선택) */
  pid?: number;
}

export interface InstanceFilter {
  eventId?: string;
  teamId?: string;
  kind?: InstanceKind;
  status?: InstanceHandle['status'][];
}

/** 헬스체크 원시 결과 — 워커의 K-of-N 평가 입력 (FR-A10) */
export interface HealthProbeResult {
  ok: boolean;
  /** http: 응답 상태 코드 */
  status?: number;
  /** http: 응답 본문 (길이 제한 적용) */
  body?: string;
  /** tcp: 연결 성공 여부 */
  tcpConnected?: boolean;
  /**
   * 프로브를 실행할 수 없었음을 의미한다 (H-3) — 예: 프로바이더 데몬 호출
   * 예외(인스펙트 실패, 데몬 다운). `ok:false`는 "프로브가 서비스 상태를
   * 평가해 내린 결론(unhealthy)"이고, `unavailable:true`는 "평가 자체가
   * 불가능"이다. 워커는 unavailable인 결과를 이력/채점/규칙 트리거에서
   * 제외해야 한다 — 데몬 장애가 팀 실수로 채점되는 것을 막는다 (fail-open을
   * 채점 경로로 새지 않게 한다).
   */
  unavailable?: boolean;
}

/**
 * 인스턴스 스냅샷 결과 (M5 레인지 FR-C2 — snapshotInstance의 반환).
 * ref는 프로바이더 참조(복원 가능 지점), metadata는 재현 정보(spec/env 등).
 */
export interface InstanceSnapshot {
  /** 프로바이더 참조 (docker: 커밋 이미지, local: 메타데이터 참조 키) */
  ref: string;
  metadata: Record<string, unknown>;
}

/**
 * 모든 프로바이더가 만족해야 하는 계약.
 *
 * 오류 정책: 원시 프로바이더 오류(docker HTTP 등)를 호출자에게 그대로 던지지 않는다.
 * - createInstance/restartInstance 실패 → status='error' + error 메시지인 핸들 반환.
 * - destroyInstance는 멱등 (이미 없는 리소스 → 정상 반환).
 * - healthCheck는 예외 대신 {ok:false} 결과 반환.
 * - snapshotInstance 실패 → 메타데이터 전용 스냅샷으로 폴백 (예외 대신).
 */
export interface RunnerProvider {
  readonly kind: ProviderKind;
  createInstance(spec: InstanceSpec): Promise<InstanceHandle>;
  getInstance(id: string): Promise<InstanceHandle | null>;
  listInstances(filter?: InstanceFilter): Promise<InstanceHandle[]>;
  healthCheck(id: string): Promise<HealthProbeResult>;
  restartInstance(id: string): Promise<InstanceHandle>;
  destroyInstance(id: string): Promise<void>;
  /** TTL용 접근 기록 (아이들 회수 기준 갱신) */
  touchInstance(id: string): Promise<void>;
  /**
   * 아이들 정지 (FR-A7: idleStopMin 후 정지). 선택 메서드 —
   * 미구현 시 InstanceManager는 DB 상태만 'stopped'로 강등한다.
   */
  stopInstance?(id: string): Promise<InstanceHandle>;
  /**
   * 인스턴스 상태 스냅샷 (M5 레인지 — plan §3.1.2). 선택 메서드 —
   * 미구현 시 호출자는 메타데이터 전용 스냅샷으로 폴백한다.
   * 스냅샷으로 리셋: 호출자가 ref/metadata(스펙)에서 인스턴스를 재생성한다.
   */
  snapshotInstance?(id: string): Promise<InstanceSnapshot>;
}