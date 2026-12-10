/**
 * 헬스체크 프로브 헬퍼 — docker/local 프로바이더가 공유한다 (FR-A2).
 *
 * 프로브는 원시 결과(HealthProbeResult)만 반환하며, K-of-N 플래키 판정
 * (FR-A10)은 워커 계층(workers/healthcheck.ts)의 책임이다.
 */
import net from 'node:net';
import type { HealthCheckConfig } from '@flagstorm/shared';
import type { HealthProbeResult } from './types.js';

/** 프로브 기본 타임아웃 (ms) — 헬스체크 주기가 30초인 이벤트에서 여유로운 값 */
export const PROBE_TIMEOUT_MS = 3_000;

/** 본문 스냅샷 최대 길이 — 원장/로그 폭주 방지 */
export const PROBE_BODY_MAX_CHARS = 2_000;

/**
 * 엔드포인트(`host:port` 또는 절대 URL)를 http URL로 정규화한다.
 * 스킴이 없으면 http://를 붙인다 (로컬 프로바이더 관례: 평문 http).
 */
export function toHttpUrl(endpoint: string, path = '/'): string {
  const base = /^https?:\/\//i.test(endpoint) ? endpoint : `http://${endpoint}`;
  // endpoint에 경로가 이미 있으면(path 옵션과 중복 방지) 기본 path는 '/'로 둔다.
  const url = new URL(base);
  if (path && path !== '/' && url.pathname === '/') {
    url.pathname = path;
  }
  return url.toString();
}

/** http 프로브: 상태 코드(기대값 또는 200-399) + 선택 본문 문자열 검증 */
export async function probeHttp(
  endpoint: string,
  healthcheck?: HealthCheckConfig,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<HealthProbeResult> {
  const url = toHttpUrl(endpoint, healthcheck?.path ?? '/');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    // SSRF 방어 (보안 리뷰 M-3): 리다이렉트를 자동 추종하지 않는다 — 팀
    // 서비스의 302 Location이 내부 URL(클라우드 메타데이터 등)을 가리켜도
    // 서버가 후행 요청을 보내지 않는다. 3xx는 expectStatus와 비교된다
    // (미지정 시 기본 범위 200-399에 포함 → 리다이렉트 서비스는 헬시 판정).
    const res = await fetch(url, { signal: controller.signal, redirect: 'manual' });
    const body = (await res.text().catch(() => '')).slice(0, PROBE_BODY_MAX_CHARS);
    const statusOk = healthcheck?.expectStatus
      ? res.status === healthcheck.expectStatus
      : res.status >= 200 && res.status < 400;
    const bodyOk = healthcheck?.expectBody ? body.includes(healthcheck.expectBody) : true;
    return { ok: statusOk && bodyOk, status: res.status, body };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/** tcp 프로브: 소켓 연결 성공 여부만 반환 (FR-A2) */
export function probeTcp(
  endpoint: string,
  healthcheck?: HealthCheckConfig,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<HealthProbeResult> {
  // 프로브 대상 = 서비스 포트 (보안 리뷰 L-2): 엔드포인트에 명시적
  // (프로바이더 매핑) 포트가 있으면 그 포트를 우선 프로브한다 — 서버 호스트의
  // 임의 포트를 스캔하는 oracle를 피한다. 포트가 없으면 healthcheck.port로
  // 폴백한다.
  const bare = endpoint.replace(/^https?:\/\//i, '').split('/')[0]!;
  const hostPort = bare.includes(':')
    ? bare
    : healthcheck?.port !== undefined
      ? withPort(endpoint, healthcheck.port)
      : bare;
  const idx = hostPort.lastIndexOf(':');
  if (idx <= 0) return Promise.resolve({ ok: false, tcpConnected: false });
  const host = hostPort.slice(0, idx);
  const port = Number(hostPort.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return Promise.resolve({ ok: false, tcpConnected: false });
  }
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (result: HealthProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done({ ok: false, tcpConnected: false }), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => done({ ok: true, tcpConnected: true }));
    socket.once('error', () => done({ ok: false, tcpConnected: false }));
  });
}

function withPort(endpoint: string, port: number): string {
  const host = endpoint.replace(/^https?:\/\//i, '').split('/')[0]!;
  const hostOnly = host.includes(':') ? host.slice(0, host.lastIndexOf(':')) : host;
  return `${hostOnly}:${port}`;
}

/**
 * 프로바이더 공통 프로브 진입점: 엔드포인트 + 헬스체크 설정으로 원시 결과 반환.
 * 헬스체크 설정이 없으면 http 프로브(기본)를 사용한다.
 */
export function probeEndpoint(
  endpoint: string | undefined,
  healthcheck?: HealthCheckConfig,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<HealthProbeResult> {
  if (!endpoint) return Promise.resolve({ ok: false });
  const type = healthcheck?.type ?? 'http';
  return type === 'tcp' ? probeTcp(endpoint, healthcheck, timeoutMs) : probeHttp(endpoint, healthcheck, timeoutMs);
}