/**
 * providers 배럴 + InstanceManager — 프로바이더 공통 라이프사이클 계층.
 *
 * InstanceManager는 RunnerProvider + 인스턴스 스토어(instances 테이블)를 묶어
 * 스펙의 프로바이더별 요구사항(지연 생성, 아이들 TTL, 명시적 리셋 — FR-A7)을
 * 프로바이더 무관하게 구현한다. docker/local 어느 프로바이더와도 동작한다.
 *
 * 스토어 주입:
 * - `drizzleInstanceStore(db)` — 실제 PostgreSQL instances 테이블 (운영).
 * - `MemoryInstanceStore` — 인메모리 (테스트/단일 프로세스 dev).
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { InstanceKind, InstanceStatus, ProviderKind } from '@flagstorm/shared';
import { instances as instancesTable, type InstanceRow } from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { InstanceSpec, RunnerProvider } from './types.js';

export {
  DockerProvider,
  LABEL_EVENT,
  LABEL_INSTANCE,
  LABEL_TEAM,
  LABEL_KIND,
} from './docker.js';
export type {
  DockerClientLike,
  DockerContainerLike,
  DockerInspectLike,
  DockerListEntryLike,
  DockerProviderOptions,
} from './docker.js';
export { LocalProvider } from './local.js';
export { probeEndpoint, probeHttp, probeTcp, PROBE_TIMEOUT_MS } from './probe.js';
export type {
  HealthProbeResult,
  InstanceFilter,
  InstanceHandle,
  InstanceSpec,
  RunnerProvider,
} from './types.js';

// ─────────────────────────────────────────────
// 매니지드 인스턴스 (instances 테이블 행 미러)
// ─────────────────────────────────────────────

export interface ManagedInstance {
  id: string;
  eventId: string;
  teamId: string;
  provider: ProviderKind;
  providerRef: string | null;
  kind: InstanceKind;
  refId: string | null;
  status: InstanceStatus;
  lastAccessedAt: Date | null;
  createdAt: Date;
  destroyedAt: Date | null;
  /** 프로바이더 핸들의 엔드포인트 (저장하지 않고 조회 시 병합 — 편의 필드) */
  endpoint?: string;
  /**
   * 버전 고정 스펙 스냅샷 (M5 FR-C1 — instances.spec_snapshot).
   * 선택 필드: 매니저는 직접 쓰지 않고 라우트 계층이 기록한다
   * (ranges.ts writeSpecSnapshot). 매니저 update 시 유실되지 않도록
   * toRow/fromRow가 왕복 보존한다.
   */
  specSnapshot?: Record<string, unknown> | null;
}

export interface InstanceStoreFilter {
  eventId?: string;
  teamId?: string;
  kind?: InstanceKind;
  statuses?: InstanceStatus[];
}

export interface InstanceStore {
  insert(record: ManagedInstance): Promise<ManagedInstance>;
  update(id: string, patch: Partial<ManagedInstance>): Promise<ManagedInstance | null>;
  get(id: string): Promise<ManagedInstance | null>;
  list(filter?: InstanceStoreFilter): Promise<ManagedInstance[]>;
}

export interface InstanceTtlConfig {
  /** 분 — 이 시간 이상 아이들면 정지 (기본 30) */
  idleStopMin: number;
  /** 시간 — 정지 상태가 이 시간 이상이면 폐기 (기본 4) */
  destroyHr: number;
}

/**
 * InstanceSpec → jsonb 스냅샷 형태 (H-2 영속 스펙). InstanceSpec은 인터페이스
 *라 Record<string, unknown>에 대한 암시적 인덱스 시그니처가 없다 — 구조적
 *호환(모든 필드가 JSON 직렬화 가능)이므로 캐스트로 변환한다.
 */
function specToSnapshot(spec: InstanceSpec): Record<string, unknown> {
  return spec as unknown as Record<string, unknown>;
}

/**
 * spec_snapshot jsonb → InstanceSpec 정규화 (읽기측). 두 쓰기 형태가 공존한다:
 * - InstanceManager: 원시 InstanceSpec (specToSnapshot — eventId/teamId가
 *   최상위에 있는 직접 객체).
 * - 라우트 계층 (ranges.ts writeSpecSnapshot): 래퍼 형태
 *   `{ template, spec, nodes, quotas, objectives, lastSnapshot? }` — 실제
 *   InstanceSpec은 `spec` 키에 중첩된다.
 * 기존 행이 어느 형태든 복원 가능해야 한다 (재시작 후 recreate/reset 경로).
 * 최상위 필드를 우선하고, 없으면 중첩 `spec`을 시도한다. 둘 다 아니면 null.
 */
export function specFromSnapshot(
  snapshot: Record<string, unknown> | null | undefined,
): InstanceSpec | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const looksLikeSpec = (o: unknown): o is InstanceSpec =>
    !!o &&
    typeof o === 'object' &&
    typeof (o as Record<string, unknown>).eventId === 'string' &&
    typeof (o as Record<string, unknown>).teamId === 'string';
  if (looksLikeSpec(snapshot)) return snapshot as InstanceSpec;
  const nested = (snapshot as Record<string, unknown>).spec;
  if (looksLikeSpec(nested)) return nested as InstanceSpec;
  return null;
}

export const DEFAULT_INSTANCE_TTL: InstanceTtlConfig = { idleStopMin: 30, destroyHr: 4 };

export interface TtlTransition {
  instanceId: string;
  /** 인스턴스의 이벤트 id — 감사 로그/퍼블리싱 컨텍스트 (FR-A7/FR-C2 감사 배선용) */
  eventId: string;
  from: InstanceStatus;
  to: InstanceStatus;
  reason: 'idle_stop' | 'idle_destroy';
  at: Date;
}

export interface ResetResult {
  /** 감사 로그 action (audit_log.action 규약) */
  action: 'instance.reset';
  actor: { type: 'system'; name: string };
  before: ManagedInstance | null;
  after: ManagedInstance | null;
}

// ─────────────────────────────────────────────
// InstanceManager
// ─────────────────────────────────────────────

export interface InstanceManagerOptions {
  /** 테스트 주입용 시계 (기본 system clock) */
  now?: () => Date;
}

export class InstanceManager {
  private readonly provider: RunnerProvider;
  private readonly store: InstanceStore;
  private readonly now: () => Date;
  /** 재시작/리셋용 스펙 캐시 (프로바이더 무관 — 스펙은 프로바이더 계약 타입) */
  private readonly specCache = new Map<string, InstanceSpec>();

  constructor(provider: RunnerProvider, store: InstanceStore, opts: InstanceManagerOptions = {}) {
    this.provider = provider;
    this.store = store;
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * 지연 생성(lazy create-on-first-access, FR-A7):
   * 같은 (eventId, teamId, kind)의 살아있는 인스턴스가 있으면 재사용하고,
   * 정지 상태면 재시작으로 깨우며, 없으면 생성한다.
   *
   * 재사용 우선순위는 동일 refId → refId 무관 최신 순이다.
   */
  async ensureInstance(
    eventId: string,
    teamId: string,
    kind: InstanceKind,
    refId: string | null,
    specFactory: () => InstanceSpec,
  ): Promise<ManagedInstance> {
    const existing = await this.store.list({ eventId, teamId, kind });
    const live = existing
      .filter((m) => m.status !== 'destroyed')
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const candidate =
      live.find((m) => m.refId === refId) ?? (refId === null ? live[0] : undefined) ?? live[0];

    if (candidate) {
      return this.wakeOrHeal(candidate);
    }

    // 최초 접근 — 지연 생성
    const spec = specFactory();
    const handle = await this.provider.createInstance(spec);
    const record = await this.store.insert({
      id: randomUUID(),
      eventId,
      teamId,
      provider: this.provider.kind,
      providerRef: handle.status === 'error' ? null : handle.id,
      kind,
      refId,
      status: handle.status === 'error' ? 'error' : 'running',
      // H-2: 스펙을 행에 영속 — 서버 재시작 후에도 복원 가능
      // (인메모리 specCache는 내구성 없음). 리셋/재생성의 폴백 체인 일부.
      specSnapshot: specToSnapshot(spec),
      lastAccessedAt: this.now(),
      createdAt: this.now(),
      destroyedAt: null,
    });
    this.specCache.set(record.id, spec);
    return { ...record, endpoint: handle.endpoint };
  }

  /** 접근 기록 — TTL 회수 기준 갱신 (프로바이더 + DB 모두) */
  async touchInstance(id: string): Promise<ManagedInstance | null> {
    const row = await this.store.get(id);
    if (!row) return null;
    const now = this.now();
    if (row.providerRef) await this.provider.touchInstance(row.providerRef).catch(() => undefined);
    return this.store.update(id, { lastAccessedAt: now });
  }

  /**
   * 아이들 TTL 회수 (FR-A7): 정지 후 destroyHr 초과 시 폐기.
   * - running && 아이들 > idleStopMin → 정지 (프로바이더 stop 지원 시 호출,
   *   미지원 시 DB 상태만 'stopped'로 강등).
   * - stopped && 아이들 > destroyHr → 폐기(프로바이더 destroy + 행 'destroyed').
   * 반환값은 상태 전이 목록(감사/퍼블리셔 콜백 입력).
   */
  async reapIdle(
    ttl: InstanceTtlConfig = DEFAULT_INSTANCE_TTL,
    at: Date = this.now(),
  ): Promise<TtlTransition[]> {
    const transitions: TtlTransition[] = [];
    const rows = await this.store.list({ statuses: ['running', 'stopped', 'pending'] });
    for (const row of rows) {
      const idleRef = row.lastAccessedAt ?? row.createdAt;
      const idleMs = at.getTime() - idleRef.getTime();
      if (
        (row.status === 'running' || row.status === 'pending') &&
        idleMs > ttl.idleStopMin * 60_000
      ) {
        if (row.providerRef && this.provider.stopInstance) {
          const handle = await this.provider.stopInstance(row.providerRef);
          await this.store.update(row.id, { status: handle.status === 'error' ? 'error' : 'stopped' });
        } else {
          await this.store.update(row.id, { status: 'stopped' });
        }
        transitions.push({ instanceId: row.id, eventId: row.eventId, from: row.status, to: 'stopped', reason: 'idle_stop', at });
      } else if (row.status === 'stopped' && idleMs > ttl.destroyHr * 3_600_000) {
        if (row.providerRef) await this.provider.destroyInstance(row.providerRef);
        await this.store.update(row.id, { status: 'destroyed', destroyedAt: at });
        transitions.push({ instanceId: row.id, eventId: row.eventId, from: row.status, to: 'destroyed', reason: 'idle_destroy', at });
      }
    }
    return transitions;
  }

  /**
   * 명시적 리셋 (FR-A7): 폐기 + 동일 스펙으로 재생성. 점수 이력은 보존된다
   * (인스턴스만 교체). 감사 로그에 기록 가능한 형태(원래 before/after)로 반환.
   */
  async resetInstance(id: string, specFactory?: () => InstanceSpec): Promise<ResetResult> {
    const before = await this.store.get(id);
    if (!before) throw new Error(`InstanceManager.resetInstance: 인스턴스 ${id}를 찾을 수 없습니다.`);

    // 이전 인스턴스 폐기 (best-effort — 없어도 리셋 진행)
    if (before.providerRef) {
      await this.provider.destroyInstance(before.providerRef).catch(() => undefined);
    }

    // 스펙 해석 체인 (H-2): 주입 팩토리 → 인메모리 캐시 → 영속된
    // spec_snapshot (재시작 후 복원). 모두 없으면 예외. 스냅샷은 원시
    // InstanceSpec 또는 라우트 계층 래퍼 형태일 수 있다 (specFromSnapshot).
    const spec =
      specFactory?.() ??
      this.specCache.get(id) ??
      specFromSnapshot(before.specSnapshot) ??
      undefined;
    if (!spec) {
      throw new Error(
        `InstanceManager.resetInstance: 인스턴스 ${id}의 스펙을 알 수 없습니다 (specFactory, 캐시 또는 spec_snapshot 필요).`,
      );
    }
    const handle = await this.provider.createInstance(spec);
    const updated = await this.store.update(id, {
      provider: this.provider.kind,
      providerRef: handle.status === 'error' ? null : handle.id,
      status: handle.status === 'error' ? 'error' : 'running',
      // 리셋된 스펙도 행에 영속 — 다음 재시작 주기의 복원 지점. 기존
      // 스냅샷 메타데이터(라우트 계층 기록분)를 보존하며 병합한다.
      specSnapshot: { ...(before.specSnapshot ?? {}), ...specToSnapshot(spec) },
      lastAccessedAt: this.now(),
      destroyedAt: null,
    });
    this.specCache.set(id, spec);
    return {
      action: 'instance.reset',
      actor: { type: 'system', name: 'InstanceManager' },
      before,
      // 엔드포인트 병합 — store 행에는 엔드포인트 컬럼이 없고 핸들의
      // 엔드포인트는 편의 필드다. ensureInstance/recreate와 동일 패턴:
      // 리셋 후 소비자가 새 (동적 재할당된) 포트를 알아야 한다.
      after: updated ? { ...updated, endpoint: handle.endpoint } : null,
    };
  }

  /** 정지→running 깨우기 또는 error 상태 인스턴스 치유 (재사용 경로 내부) */
  private async wakeOrHeal(row: ManagedInstance): Promise<ManagedInstance> {
    if (row.status === 'running') {
      await this.touchInstance(row.id);
      return row;
    }
    if (row.status === 'stopped') {
      if (!row.providerRef) {
        // 정지인데 프로바이더 참조가 없으면 재생성
        return this.recreate(row);
      }
      const handle = await this.provider.restartInstance(row.providerRef);
      if (handle.status === 'error') {
        return this.store.update(row.id, { status: 'error' }).then((r) => r ?? row);
      }
      const updated = await this.store.update(row.id, {
        status: 'running',
        providerRef: handle.id,
        lastAccessedAt: this.now(),
      });
      return { ...(updated ?? row), endpoint: handle.endpoint };
    }
    if (row.status === 'error' || row.status === 'pending') {
      // 에러/미완성 행은 폐기 후 동일 스펙으로 재생성
      return this.recreate(row);
    }
    return row;
  }

  private async recreate(row: ManagedInstance): Promise<ManagedInstance> {
    // 스펙 해석 체인 (H-2): 인메모리 캐시(재시작 전) → 영속된
    // spec_snapshot(재시작 후) — 재시작에 견디는 인스턴스 복구.
    // 스냅샷은 매니저(원시 InstanceSpec) 또는 라우트 계층(래퍼 형태 —
    // ranges.ts writeSpecSnapshot)이 썼을 수 있으므로 specFromSnapshot으로
    // 정규화한다. 캐스트 직접 사용 시 래퍼 형태에서 eventId/teamId가
    // 사라져 프로바이더가 undefined 필드로 크래시한다 (회귀 방지).
    const spec =
      this.specCache.get(row.id) ?? specFromSnapshot(row.specSnapshot) ?? undefined;
    if (!spec) {
      throw new Error(
        `InstanceManager: 인스턴스 ${row.id} 재생성용 스펙이 없습니다 (캐시·spec_snapshot 모두 부재 — ensureInstance로 생성된 인스턴스여야 합니다).`,
      );
    }
    if (row.providerRef) {
      await this.provider.destroyInstance(row.providerRef).catch(() => undefined);
    }
    const handle = await this.provider.createInstance(spec);
    return this.store.update(row.id, {
      provider: this.provider.kind,
      providerRef: handle.status === 'error' ? null : handle.id,
      status: handle.status === 'error' ? 'error' : 'running',
      // 라우트 계층 메타데이터(template/nodes/quotas/objectives) 보존 +
      // 최상위에 현재 스펙 필드를 병합 (스냅샷 왕복 손실 방지).
      specSnapshot: { ...(row.specSnapshot ?? {}), ...specToSnapshot(spec) },
      lastAccessedAt: this.now(),
      destroyedAt: null,
    }).then((r) => (r ? { ...r, endpoint: handle.endpoint } : row));
  }
}

// ─────────────────────────────────────────────
// 스토어 구현
// ─────────────────────────────────────────────

/** 인메모리 스토어 — 테스트와 단일 프로세스 dev용 */
export class MemoryInstanceStore implements InstanceStore {
  private readonly rows = new Map<string, ManagedInstance>();

  async insert(record: ManagedInstance): Promise<ManagedInstance> {
    this.rows.set(record.id, structuredClone(record));
    return structuredClone(record);
  }

  async update(id: string, patch: Partial<ManagedInstance>): Promise<ManagedInstance | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    const updated = { ...row, ...patch };
    this.rows.set(id, structuredClone(updated));
    return structuredClone(updated);
  }

  async get(id: string): Promise<ManagedInstance | null> {
    const row = this.rows.get(id);
    return row ? structuredClone(row) : null;
  }

  async list(filter: InstanceStoreFilter = {}): Promise<ManagedInstance[]> {
    let rows = [...this.rows.values()];
    if (filter.eventId) rows = rows.filter((r) => r.eventId === filter.eventId);
    if (filter.teamId) rows = rows.filter((r) => r.teamId === filter.teamId);
    if (filter.kind) rows = rows.filter((r) => r.kind === filter.kind);
    if (filter.statuses) rows = rows.filter((r) => filter.statuses!.includes(r.status));
    return rows.map((r) => structuredClone(r));
  }
}

/**
 * Drizzle 스토어 — 실제 PostgreSQL instances 테이블에 영속 (운영 경로).
 * 스키마는 server/src/db/schema.ts의 instances 테이블을 사용한다 (변경 금지).
 */
export function drizzleInstanceStore(db: Db): InstanceStore {
  const toRow = (m: ManagedInstance): InstanceRow => ({
    id: m.id,
    eventId: m.eventId,
    teamId: m.teamId,
    provider: m.provider,
    providerRef: m.providerRef,
    kind: m.kind,
    refId: m.refId,
    status: m.status,
    specSnapshot: m.specSnapshot ?? null,
    lastAccessedAt: m.lastAccessedAt,
    createdAt: m.createdAt,
    destroyedAt: m.destroyedAt,
  });

  const fromRow = (r: InstanceRow): ManagedInstance => ({
    id: r.id,
    eventId: r.eventId,
    teamId: r.teamId,
    provider: r.provider,
    providerRef: r.providerRef,
    kind: r.kind,
    refId: r.refId,
    status: r.status,
    // jsonb는 $type<$>() 없이 선언되어 unknown으로 추론된다 — 계약 타입으로 캐스트
    specSnapshot: (r.specSnapshot as Record<string, unknown> | null) ?? null,
    lastAccessedAt: r.lastAccessedAt,
    createdAt: r.createdAt,
    destroyedAt: r.destroyedAt,
  });

  async function get(id: string): Promise<ManagedInstance | null> {
    const [row] = await db.select().from(instancesTable).where(eq(instancesTable.id, id));
    return row ? fromRow(row) : null;
  }

  const store: InstanceStore = {
    async insert(record) {
      const [row] = await db.insert(instancesTable).values(toRow(record)).returning();
      return fromRow(row!);
    },
    async update(id, patch) {
      const current = await get(id);
      if (!current) return null;
      const [row] = await db
        .update(instancesTable)
        .set(toRow({ ...current, ...patch }))
        .where(eq(instancesTable.id, id))
        .returning();
      return row ? fromRow(row) : null;
    },
    get,
    async list(filter = {}) {
      const conditions = [];
      if (filter.eventId) conditions.push(eq(instancesTable.eventId, filter.eventId));
      if (filter.teamId) conditions.push(eq(instancesTable.teamId, filter.teamId));
      if (filter.kind) conditions.push(eq(instancesTable.kind, filter.kind));
      if (filter.statuses && filter.statuses.length > 0) {
        conditions.push(inArray(instancesTable.status, filter.statuses));
      }
      const where = conditions.length > 0 ? and(...conditions) : undefined;
      const rows = where
        ? await db.select().from(instancesTable).where(where)
        : await db.select().from(instancesTable);
      return rows.map(fromRow);
    },
  };
  return store;
}