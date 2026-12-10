/**
 * LocalRunnerProvider — Docker 없이 dev/CI에서 RunnerProvider 계약을 만족하는
 * 자식 프로세스 기반 구현 (research/03 §3.2: local provider).
 *
 * 동작:
 * - createInstance: `sh -c <spec.command>` 자식 프로세스를 spawn하고 즉시
 *   status='running' 핸들 반환 (지연 생성 시뮬레이션 — 프로세스 기동은 비차단).
 * - 헬스체크: 프로바이더 공통 프로브(probe.ts) 사용 — docker 프로바이더와 동일 로직.
 * - destroyInstance: SIGKILL 후 종료 대기(최대 2초), 레지스트리에서 제거.
 *
 * 한계(문서화): cgroups 부재로 리소스 쿼터(CPU/메모리/디스크)는 강제하지 않는다
 * (best-effort). 운영 격리가 필요하면 docker 프로바이더(또는 nsjail/bubblewrap
 * 래핑 이미지)를 사용한다 — 연구 §3.2의 provider 표 참조.
 *
 * 관례: 엔드포인트는 `localhost:{첫 번째 포트 internal}` — 로컬 프로세스는
 * 컨테이너 포트 매핑이 없으므로 프로세스가 그 포트에 바인딩해야 한다.
 */
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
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

/** destroy 시 프로세스 종료 대기 시간 (ms) */
const DESTROY_EXIT_TIMEOUT_MS = 2_000;

interface LocalEntry {
  handle: InstanceHandle;
  child: ChildProcess;
}

export class LocalProvider implements RunnerProvider {
  readonly kind: ProviderKind = 'local';

  private readonly registry = new Map<string, LocalEntry>();

  async createInstance(spec: InstanceSpec): Promise<InstanceHandle> {
    if (!spec.command) {
      throw new Error('LocalProvider: spec.command는 필수입니다 (자식 프로세스 실행 명령).');
    }
    const id = randomUUID();
    const now = new Date();
    const handle: InstanceHandle = {
      id,
      spec,
      status: 'running',
      createdAt: now,
      lastAccessedAt: now,
      endpoint: this.endpointFor(spec),
    };
    const child = this.spawnChild(spec);
    handle.pid = child.pid;
    // 프로세스 종료 감지: 핸들 상태를 stopped로 강등 (외부 오류는 삼킨다)
    child.once('exit', () => {
      const entry = this.registry.get(id);
      if (entry && entry.handle.status !== 'destroyed') {
        entry.handle.status = 'stopped';
      }
    });
    this.registry.set(id, { handle, child });
    return handle;
  }

  async getInstance(id: string): Promise<InstanceHandle | null> {
    return this.registry.get(id)?.handle ?? null;
  }

  async listInstances(filter: InstanceFilter = {}): Promise<InstanceHandle[]> {
    const out: InstanceHandle[] = [];
    for (const { handle } of this.registry.values()) {
      if (filter.eventId && handle.spec.eventId !== filter.eventId) continue;
      if (filter.teamId && handle.spec.teamId !== filter.teamId) continue;
      if (filter.kind && handle.spec.kind !== filter.kind) continue;
      if (filter.status && !filter.status.includes(handle.status)) continue;
      out.push(handle);
    }
    return out;
  }

  async healthCheck(id: string): Promise<HealthProbeResult> {
    const entry = this.registry.get(id);
    // H-3: 인스턴스 자체가 없으면 "평가 불가" — 서비스 unhealthy(ok:false)와 구분
    if (!entry) return { ok: false, unavailable: true };
    // stopped/destroyed는 유효한 평가 결과(프로세스 미실행 = 서비스 down)
    if (entry.handle.status === 'stopped' || entry.handle.status === 'destroyed') {
      return { ok: false };
    }
    return probeEndpoint(entry.handle.endpoint, entry.handle.spec.healthcheck);
  }

  async restartInstance(id: string): Promise<InstanceHandle> {
    const entry = this.registry.get(id);
    if (!entry) {
      throw new Error(`LocalProvider.restartInstance: 인스턴스 ${id}를 찾을 수 없습니다.`);
    }
    // 이전 프로세스 정리 (종료 대기 — 결정적 교체)
    const old = entry.child;
    this.killChild(old);
    await this.waitForExit(old);
    const child = this.spawnChild(entry.handle.spec);
    child.once('exit', () => {
      const cur = this.registry.get(id);
      if (cur && cur.handle.status !== 'destroyed') cur.handle.status = 'stopped';
    });
    entry.child = child;
    entry.handle.status = 'running';
    entry.handle.lastAccessedAt = new Date();
    entry.handle.error = undefined;
    entry.handle.pid = child.pid;
    return entry.handle;
  }

  async stopInstance(id: string): Promise<InstanceHandle> {
    const entry = this.registry.get(id);
    if (!entry) {
      throw new Error(`LocalProvider.stopInstance: 인스턴스 ${id}를 찾을 수 없습니다.`);
    }
    this.killChild(entry.child);
    entry.handle.status = 'stopped';
    return entry.handle;
  }

  async destroyInstance(id: string): Promise<void> {
    const entry = this.registry.get(id);
    if (!entry) return; // 멱등: 없는 인스턴스는 정상
    entry.handle.status = 'destroyed';
    const child = entry.child;
    this.registry.delete(id);
    this.killChild(child);
    await this.waitForExit(child);
  }

  async touchInstance(id: string): Promise<void> {
    const entry = this.registry.get(id);
    if (entry) entry.handle.lastAccessedAt = new Date();
  }

  /**
   * 인스턴스 스냅샷 (M5 레인지 FR-C2, plan §3.1.2).
   * local 프로바이더는 커밋 이미지가 없으므로 메타데이터 전용 스냅샷이다:
   * spec+env JSON을 ref/metadata로 반환한다. 스냅샷으로의 리셋은 호출자가
   * metadata.spec에서 동일 스펙의 프로세스를 재생성하는 방식이다.
   * 없는 인스턴스는 재던진다 (restart/stop과 동일한 로컬 관례).
   */
  async snapshotInstance(id: string): Promise<InstanceSnapshot> {
    const entry = this.registry.get(id);
    if (!entry) {
      throw new Error(
        `LocalProvider.snapshotInstance: 인스턴스 ${id}를 찾을 수 없습니다.`,
      );
    }
    const ts = Date.now();
    const { handle } = entry;
    return {
      ref: `local-snapshot:${id}:${ts}`,
      metadata: {
        provider: this.kind,
        instanceId: id,
        spec: handle.spec,
        env: handle.spec.env ?? {},
        pid: handle.pid ?? null,
        capturedAt: new Date(ts).toISOString(),
        committed: false,
      },
    };
  }

  /** 테스트/운영 관찰용: 실행 중 프로세스 목록 (pid 확인용) */
  listProcesses(): Array<{ id: string; pid: number | undefined; status: InstanceHandle['status'] }> {
    return [...this.registry.entries()].map(([id, e]) => ({
      id,
      pid: e.child.pid,
      status: e.handle.status,
    }));
  }

  private spawnChild(spec: InstanceSpec): ChildProcess {
    const child = spawn('/bin/sh', ['-c', spec.command ?? 'true'], {
      detached: false,
      stdio: 'ignore',
      // 부모 process.env 전체를 상속하지 않는다 (비밀/환경 유출 방지, NFR-6).
      // 셸과 node 실행에 필요한 최소 변수만 전달하고 spec.env를 병합한다.
      env: {
        PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        ...(spec.env ?? {}),
      },
    });
    // spawn 실패(exit 없음, error 이벤트)는 핸들 error로 표시
    child.once('error', () => {
      for (const e of this.registry.values()) {
        if (e.child === child) {
          e.handle.status = 'error';
          e.handle.error = '로컬 프로세스 spawn 실패';
        }
      }
    });
    return child;
  }

  private endpointFor(spec: InstanceSpec): string | undefined {
    const first = spec.ports?.[0];
    return first ? `localhost:${first.internal}` : undefined;
  }

  private killChild(child: ChildProcess): void {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // 이미 종료된 프로세스 — 무시
      }
    }
  }

  private waitForExit(child: ChildProcess): Promise<void> {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        child.removeAllListeners('exit');
        resolve();
      }, DESTROY_EXIT_TIMEOUT_MS);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}