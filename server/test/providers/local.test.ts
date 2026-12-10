/**
 * LocalProvider 통합 테스트 — 실제 자식 프로세스(node -e 원라인 서버)를 spawn해
 * 검증한다. Docker 불필요 (CI에서 프로바이더 계약의 local 쪽을 증명).
 *
 * 프로세스 위생: afterEach가 프로바이더의 모든 잔여 프로세스를 폐기한다 —
 * 테스트가 중간에 실패하더라도 자식 프로세스가 유출되지 않는다 (과거: 실패한
 * 테스트의 'flagstorm-ok' 서버가 호스트에 잔존 관찰됨).
 * 포트: OS 할당 에페메럴 포트(pickFreePort) — 랜덤 포트 방식의 충돌 flake 제거.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalProvider } from '../../src/providers/local.js';
import type { InstanceSpec } from '../../src/providers/types.js';
import { pickFreePort } from '../helpers.js';

function httpServerCommand(port: number): string {
  return `node -e "require('http').createServer((q,s)=>s.end('flagstorm-ok')).listen(${port})"`;
}

function tcpServerCommand(port: number): string {
  return `node -e "require('net').createServer().listen(${port})"`;
}

/** 헬스체크가 ok 될 때까지 폴링 (프로세스 기동 대기) */
async function waitForHealth(
  provider: LocalProvider,
  id: string,
  timeoutMs = 8000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await provider.healthCheck(id);
    if (result.ok) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

const BASE_SPEC: InstanceSpec = {
  eventId: 'ev-local',
  teamId: 'team-local',
  kind: 'challenge_service',
  name: 'tiny-http',
};

describe('LocalProvider (실제 프로세스)', () => {
  let provider: LocalProvider;

  beforeEach(() => {
    provider = new LocalProvider();
  });

  afterEach(async () => {
    // 테스트 성패와 무관하게 잔여 프로세스 폐기 (유출 방지)
    for (const p of provider.listProcesses()) {
      await provider.destroyInstance(p.id).catch(() => undefined);
    }
  });

  it('createInstance가 프로세스를 spawn하고 healthCheck가 ok를 반환한다', async () => {
    const port = await pickFreePort();
    const handle = await provider.createInstance({
      ...BASE_SPEC,
      command: httpServerCommand(port),
      ports: [{ internal: port, protocol: 'http' }],
      healthcheck: { type: 'http', path: '/', expectBody: 'flagstorm-ok' },
    });

    expect(handle.status).toBe('running');
    expect(handle.endpoint).toBe(`localhost:${port}`);
    expect(handle.pid).toBeGreaterThan(0);

    const ok = await waitForHealth(provider, handle.id);
    expect(ok).toBe(true);
    const result = await provider.healthCheck(handle.id);
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.body).toContain('flagstorm-ok');

    await provider.destroyInstance(handle.id);
  }, 15_000);

  it('destroyInstance는 프로세스를 종료시킨다 (pid 소멸 확인)', async () => {
    const port = await pickFreePort();
    const handle = await provider.createInstance({
      ...BASE_SPEC,
      command: httpServerCommand(port),
      ports: [{ internal: port, protocol: 'tcp' }],
    });
    const pid = handle.pid!;
    expect(await waitForHealth(provider, handle.id)).toBe(true);

    await provider.destroyInstance(handle.id);

    // 프로세스가 실제로 사라졌는지 OS 수준에서 확인
    expect(() => process.kill(pid, 0)).toThrow();
    expect(provider.listProcesses().map((p) => p.id)).not.toContain(handle.id);
    // 멱등: 없는 인스턴스 destroy는 정상
    await expect(provider.destroyInstance(handle.id)).resolves.toBeUndefined();
  }, 15_000);

  it('tcp 헬스체크: net 서버 프로세스에 대해 tcpConnected를 반환한다', async () => {
    const port = await pickFreePort();
    const handle = await provider.createInstance({
      ...BASE_SPEC,
      command: tcpServerCommand(port),
      ports: [{ internal: port, protocol: 'tcp' }],
      healthcheck: { type: 'tcp' },
    });

    const ok = await waitForHealth(provider, handle.id);
    expect(ok).toBe(true);
    const result = await provider.healthCheck(handle.id);
    expect(result).toMatchObject({ ok: true, tcpConnected: true });

    await provider.destroyInstance(handle.id);
  }, 15_000);

  it('command 미지정 시 명시적 오류로 reject한다', async () => {
    await expect(provider.createInstance({ ...BASE_SPEC })).rejects.toThrow(/command/i);
  });

  it('restartInstance는 새 pid로 프로세스를 교체한다', async () => {
    const port = await pickFreePort();
    const handle = await provider.createInstance({
      ...BASE_SPEC,
      command: httpServerCommand(port),
      ports: [{ internal: port, protocol: 'http' }],
    });
    const oldPid = handle.pid!;
    expect(await waitForHealth(provider, handle.id)).toBe(true);

    const restarted = await provider.restartInstance(handle.id);
    expect(restarted.id).toBe(handle.id);
    expect(restarted.status).toBe('running');
    expect(restarted.pid).not.toBe(oldPid);
    expect(() => process.kill(oldPid, 0)).toThrow();
    // 재기동된 프로세스가 다시 헬스 통과
    expect(await waitForHealth(provider, restarted.id)).toBe(true);

    await provider.destroyInstance(handle.id);
  }, 15_000);

  it('spec.env만 자식에 전달하고 부모 process.env는 유출하지 않는다', async () => {
    process.env.FLAGSTORM_TEST_PARENT_SECRET = 'parent-secret-value';
    try {
        const port = await pickFreePort();
      const handle = await provider.createInstance({
        ...BASE_SPEC,
        command: `node -e "require('http').createServer((q,s)=>s.end(JSON.stringify({custom: process.env.CUSTOM_VAR ?? 'absent', secret: process.env.FLAGSTORM_TEST_PARENT_SECRET ?? 'absent'}))).listen(${port})"`,
        ports: [{ internal: port, protocol: 'http' }],
        env: { CUSTOM_VAR: 'from-spec' },
      });

      expect(await waitForHealth(provider, handle.id)).toBe(true);
      const result = await provider.healthCheck(handle.id);
      expect(result.ok).toBe(true);
      // 명시적 spec.env는 전달된다
      expect(result.body).toContain('"custom":"from-spec"');
      // 부모 process.env 전체 상속은 없다 (비밀 유출 방지)
      expect(result.body).toContain('"secret":"absent"');

      await provider.destroyInstance(handle.id);
    } finally {
      delete process.env.FLAGSTORM_TEST_PARENT_SECRET;
    }
  }, 15_000);

  it('미지정 id의 healthCheck는 ok:false+unavailable:true (평가 불가), getInstance는 null', async () => {
    // H-3: 인스턴스가 없으면 "평가 불가" — 서비스 unhealthy(ok:false)와 구분
    expect(await provider.healthCheck('nope')).toEqual({
      ok: false,
      unavailable: true,
    });
    expect(await provider.getInstance('nope')).toBeNull();
  });

  it('touchInstance는 lastAccessedAt을 갱신한다', async () => {
    const handle = await provider.createInstance({
      ...BASE_SPEC,
      command: 'sleep 30',
    });
    const before = handle.lastAccessedAt;
    await new Promise((r) => setTimeout(r, 20));
    await provider.touchInstance(handle.id);
    expect(handle.lastAccessedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    await provider.destroyInstance(handle.id);
  });

  it('listInstances는 eventId/teamId/kind/status로 필터링한다', async () => {
    const a = await provider.createInstance({
      ...BASE_SPEC,
      eventId: 'ev-x',
      command: 'sleep 30',
    });
    await provider.createInstance({
      ...BASE_SPEC,
      eventId: 'ev-y',
      teamId: 'team-y',
      kind: 'range',
      command: 'sleep 30',
    });

    expect(await provider.listInstances({ eventId: 'ev-x' })).toHaveLength(1);
    expect(await provider.listInstances({ teamId: 'team-y' })).toHaveLength(1);
    expect(await provider.listInstances({ kind: 'range' })).toHaveLength(1);
    expect(await provider.listInstances({ status: ['running'] })).toHaveLength(2);
    expect(await provider.listInstances({ status: ['stopped'] })).toHaveLength(0);

    await provider.stopInstance!(a.id);
    expect(await provider.listInstances({ status: ['stopped'] })).toHaveLength(1);

    // 정리: 스폰된 모든 프로세스 폐기
    for (const p of provider.listProcesses()) await provider.destroyInstance(p.id);
    expect(provider.listProcesses()).toHaveLength(0);
  });
});