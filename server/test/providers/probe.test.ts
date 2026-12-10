/**
 * 헬스 프로브 단위 테스트 (providers/probe.ts) — 보안 리뷰 M-3 (SSRF
 * 리다이렉트) 및 L-2 (TCP 프로브 대상 = 서비스 포트) 수정 검증.
 * 실제 로컬 HTTP/TCP 서버(에페메럴 포트)로 프로브 동작을 검증한다.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import {
  probeHttp,
  probeTcp,
  toHttpUrl,
} from '../../src/providers/probe.js';

describe('헬스 프로브 (probe.ts)', () => {
  let okPort = 0;
  let redirectPort = 0;
  let targetPort = 0;
  let tcpPort = 0;
  const targetRequests: string[] = [];
  const servers: Array<{ close: () => Promise<void> }> = [];

  beforeAll(async () => {
    // 200 + 본문 — 정상 프로브 대상
    const okServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('OK');
    });
    await new Promise<void>((r) => okServer.listen(0, '127.0.0.1', r));
    okPort = (okServer.address() as AddressInfo).port;
    servers.push({ close: () => new Promise((r) => okServer.close(() => r())) });

    // 302 리다이렉트 — Location이 별개 서버(내부 대상 시뮬레이션)를 가리킴
    const redirectServer = http.createServer((req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/internal` });
      res.end();
    });
    await new Promise<void>((r) => redirectServer.listen(0, '127.0.0.1', r));
    redirectPort = (redirectServer.address() as AddressInfo).port;
    servers.push({
      close: () => new Promise((r) => redirectServer.close(() => r())),
    });

    // 리다이렉트 대상 서버 — 요청이 닿으면 기록 (SSRF 추종 여부 관측)
    const targetServer = http.createServer((req, res) => {
      targetRequests.push(req.url ?? '');
      res.writeHead(200);
      res.end('internal');
    });
    await new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', r));
    targetPort = (targetServer.address() as AddressInfo).port;
    servers.push({
      close: () => new Promise((r) => targetServer.close(() => r())),
    });

    // TCP 서버 — 소켓 연결 성공만 반환하는 프로브 대상
    const tcpServer = net.createServer((socket) => socket.end());
    await new Promise<void>((r) => tcpServer.listen(0, '127.0.0.1', r));
    tcpPort = (tcpServer.address() as AddressInfo).port;
    servers.push({
      close: () => new Promise((r) => tcpServer.close(() => r())),
    });
  });

  afterAll(async () => {
    for (const s of servers) await s.close();
  });

  it('toHttpUrl — 스킴 없는 엔드포인트 정규화 + 경로 병합', () => {
    expect(toHttpUrl('localhost:8080')).toBe('http://localhost:8080/');
    expect(toHttpUrl('http://localhost:8080', '/health')).toBe(
      'http://localhost:8080/health',
    );
    // 엔드포인트에 경로가 이미 있으면 path 옵션과 중복 방지
    expect(toHttpUrl('http://localhost:8080/base', '/health')).toBe(
      'http://localhost:8080/base',
    );
  });

  it('probeHttp — 200 + 본문 스냅샷 (정상 헬시)', async () => {
    const res = await probeHttp(`http://127.0.0.1:${okPort}`);
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body).toContain('OK');
  });

  it('probeHttp — 302 리다이렉트를 추종하지 않는다 (SSRF M-3)', async () => {
    targetRequests.length = 0;
    const res = await probeHttp(`http://127.0.0.1:${redirectPort}`);
    // 기본 상태 범위(200-399)에 302 포함 → 헬시, 리다이렉트는 추종 안 함
    expect(res.ok).toBe(true);
    expect(res.status).toBe(302);
    // 리다이렉트 대상(내부 URL 시뮬레이션) 서버에는 요청이 닿지 않는다
    expect(targetRequests).toHaveLength(0);
  });

  it('probeHttp — expectStatus가 3xx와 일치하면 헬시', async () => {
    const res = await probeHttp(`http://127.0.0.1:${redirectPort}`, {
      type: 'http',
      expectStatus: 302,
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(302);
  });

  it('probeTcp — 엔드포인트 명시적 (매핑) 포트가 우선 (L-2)', async () => {
    // 엔드포인트에 명시적 포트가 있으면 healthcheck.port가 달라도
    // 엔드포인트 포트(서비스 포트)를 프로브한다.
    const res = await probeTcp(`localhost:${tcpPort}`, {
      type: 'tcp',
      port: 64_999, // 닫힌 포트 — 프로브 대상이면 무의미
    });
    expect(res.ok).toBe(true);
    expect(res.tcpConnected).toBe(true);
  });

  it('probeTcp — 포트 없는 엔드포인트는 healthcheck.port 폴백 (L-2)', async () => {
    const res = await probeTcp('localhost', { type: 'tcp', port: tcpPort });
    expect(res.ok).toBe(true);
    expect(res.tcpConnected).toBe(true);
  });

  it('probeTcp — 포트 없음 + healthcheck.port 없음 → 실패', async () => {
    const res = await probeTcp('localhost');
    expect(res.ok).toBe(false);
    expect(res.tcpConnected).toBe(false);
  });
});