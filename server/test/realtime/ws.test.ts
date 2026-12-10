/**
 * 통합 테스트 — WebSocket 게이트웨이 (실제 Docker Redis 6382 + 실제 Fastify 서버).
 * 리더보드는 계약 기반 인메모리 스텁 사용 (leaderboard.ts는 별도 테스트에서 검증).
 * 클라이언트는 Node 22 글로벌 WebSocket (undici).
 *
 * 보안 커버리지: 미인증 401, 잘못된/만료 서명 401, submit 레이트 리밋,
 * onSubmit 인증 컨텍스트 전달, 메시지당/연결당 채널 상한, 슬러그 패턴, maxPayload.
 */
import { randomBytes } from 'node:crypto';
import { get as httpGet } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { LeaderboardEntry, LeaderboardService, SubmitFlagRequest } from '@flagstorm/shared';
import {
  registerWs,
  signWsToken,
  type RegisterWsOptions,
  type WsAuthContext,
} from '../../src/realtime/ws.js';
import { createRedisPublisher } from '../../src/realtime/redis-publisher.js';
import { isRedisUp, makeTestRedis, uniqueSlug, waitFor } from './infra.js';

const redisUp = await isRedisUp();

const TEST_SECRET = 'test-ws-auth-secret-key-32bytes!!';

/** 계약(LeaderboardService) 기반 인메모리 스텁 */
function stubLeaderboard(entries: LeaderboardEntry[]): LeaderboardService {
  return {
    async applyScoringEvent() {
      /* 스텁: 집계 없음 */
    },
    async getLeaderboard() {
      return {
        updatedAt: new Date().toISOString(),
        entries,
        myTeam: entries[0] ?? null,
      };
    },
    async snapshot() {
      /* 스텁 */
    },
    async restoreFromLedger() {
      /* 스텁 */
    },
  };
}

interface TestClient {
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

async function connectClient(port: number, slug: string, token?: string): Promise<TestClient> {
  const qs = new URLSearchParams({ event: slug });
  if (token) qs.set('token', token);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${qs.toString()}`);
  const messages: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('ws connect error (upgrade rejected)'));
    const t = setTimeout(() => reject(new Error('ws connect timeout')), 3000);
    t.unref?.();
  });
  ws.onmessage = (ev) => {
    messages.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
  };
  return {
    ws,
    messages,
    close: () =>
      new Promise((resolve) => {
        ws.onclose = () => resolve();
        ws.close();
        const t = setTimeout(resolve, 1000);
        t.unref?.();
      }),
  };
}

/** 원시 HTTP GET (업그레이드 헤더 포함) — 상태 코드 단정용 */
function rawGet(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpGet(
      {
        host: '127.0.0.1',
        port,
        path,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('timeout')));
  });
}

describe.skipIf(!redisUp)('ws gateway (integration)', () => {
  let redis: Redis;
  let app: FastifyInstance | undefined;
  let port: number;
  let pub: ReturnType<typeof createRedisPublisher>;
  const openClients: TestClient[] = [];

  const stubEntries: LeaderboardEntry[] = [
    {
      rank: 1,
      teamId: 'aaaaaaaa-0000-4000-8000-000000000001',
      teamSlug: 'stub-alpha',
      teamName: 'Stub Alpha',
      total: 100,
      breakdown: { jeopardy: 100, attack: 0, defense: 0, koth: 0, bonus: 0, penalty: 0 },
    },
  ];

  beforeAll(async () => {
    redis = makeTestRedis();
    await redis.connect();
    pub = createRedisPublisher(redis, () => undefined);
  });

  afterAll(async () => {
    for (const c of openClients) await c.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    redis?.disconnect();
  });

  type StartAppOptions = Partial<Omit<RegisterWsOptions, 'redis' | 'leaderboard'>>;

  async function startApp(opts: StartAppOptions): Promise<FastifyInstance> {
    // 이전 테스트 앱 정리 (포트/구독자 누수 방지)
    if (app) await app.close().catch(() => undefined);
    const instance = Fastify({ logger: false });
    await registerWs(instance, {
      redis,
      leaderboard: stubLeaderboard(stubEntries),
      heartbeatMs: 5000,
      authSecret: TEST_SECRET,
      ...opts,
    });
    await instance.listen({ port: 0, host: '127.0.0.1' });
    port = (instance.server.address() as AddressInfo).port;
    app = instance;
    return instance;
  }

  async function newClient(slug: string, token?: string): Promise<TestClient> {
    const c = await connectClient(port, slug, token ?? signWsToken(TEST_SECRET, { sub: 'user-1', teamId: 'team-1' }));
    openClients.push(c);
    return c;
  }

  async function waitForSnapshot(c: TestClient): Promise<void> {
    await waitFor(() => c.messages[0], (m) => m.type === 'leaderboard');
  }

  it('연결 시 초기 리더보드 스냅샷 수신 (유효 토큰)', async () => {
    const slug = uniqueSlug('ws-lb');
    await startApp({});
    const c = await newClient(slug);
    const msg = await waitFor(() => c.messages[0], (m) => m.type === 'leaderboard');
    expect(msg.eventSlug).toBe(slug);
    expect(msg.entries).toEqual(stubEntries);
    expect(typeof msg.seq).toBe('number');
    await c.close();
  });

  it('토큰 없으면 HTTP 401 (업그레이드 전 거부)', async () => {
    await startApp({});
    const status = await rawGet(port, `/ws?event=${uniqueSlug('ws-noauth')}`);
    expect(status).toBe(401);
  });

  it('잘못된 서명 토큰 → 401, 만료 토큰 → 401', async () => {
    await startApp({});
    const slug = uniqueSlug('ws-badtok');
    // 다른 시크릿으로 서명 → 서명 검증 실패
    const wrongSig = signWsToken('wrong-secret-entirely-different', { sub: 'u1' });
    expect(await rawGet(port, `/ws?event=${slug}&token=${encodeURIComponent(wrongSig)}`)).toBe(401);
    // 만료 (exp: 과거)
    const expired = signWsToken(TEST_SECRET, { sub: 'u1', exp: Math.floor(Date.now() / 1000) - 60 });
    expect(await rawGet(port, `/ws?event=${slug}&token=${encodeURIComponent(expired)}`)).toBe(401);
    // 유효 토큰 → 101 (업그레이드) 또는 200/404 아님 — WebSocket 클라이언트로 검증
    const valid = signWsToken(TEST_SECRET, { sub: 'u1', teamId: 't1' });
    const c = await connectClient(port, slug, valid);
    await waitForSnapshot(c);
    await c.close();
  });

  it('event 슬러그 패턴 위반 → 400', async () => {
    await startApp({});
    expect(await rawGet(port, '/ws?event=Bad%20Slug')).toBe(400);
    expect(await rawGet(port, '/ws')).toBe(400);
  });

  it('WS 클라이언트 비인증 연결 → 실패 (401로 거부)', async () => {
    await startApp({});
    const slug = uniqueSlug('ws-cli-auth');
    await expect(connectClient(port, slug)).rejects.toThrow();
  });

  it('Stream A 토큰 형식({sub, role, exp}) 호환 — submit 인증 컨텍스트에 role 전달', async () => {
    const slug = uniqueSlug('ws-sa');
    const calls: Array<{ eventSlug: string; challengeSlug: string; req: SubmitFlagRequest; auth: WsAuthContext }> = [];
    await startApp({
      onSubmit: async (eventSlug, challengeSlug, req, auth) => {
        calls.push({ eventSlug, challengeSlug, req, auth });
        return { ok: true, submission: { id: 'sa-1' } };
      },
    });
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = signWsToken(TEST_SECRET, { sub: 'user-9', role: 'player', exp });
    const c = await newClient(slug, token);
    await waitForSnapshot(c);

    c.ws.send(
      JSON.stringify({
        type: 'submit',
        requestId: 'sa-1',
        challengeSlug: 'hello-ctf',
        submission: { idempotencyKey: 'idem-sa', payload: 'flag{sa}' },
      }),
    );
    const ack = await waitFor(
      () => c.messages.find((m) => m.type === 'ack'),
      (m) => m !== undefined,
    );
    expect(ack.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].auth.userId).toBe('user-9');
    expect(calls[0].auth.role).toBe('player');
    expect(calls[0].auth.teamId).toBeNull(); // teamId 클레임 없으면 null
    await c.close();
  });

  it('SESSION_SECRET 환경변수 폴백 (authSecret 미지정)', async () => {
    const prev = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'session-secret-from-env!!';
    try {
      const slug = uniqueSlug('ws-env');
      await startApp({ authSecret: undefined });
      const token = signWsToken('session-secret-from-env!!', { sub: 'env-user', role: 'admin' });
      const c = await newClient(slug, token);
      await waitForSnapshot(c);
      // 잘못된 시크릿으로 서명하면 거부되는지 역검증
      await c.close();
      await expect(connectClient(port, slug, signWsToken('totally-other-secret!!', { sub: 'x' })))
        .rejects.toThrow();
    } finally {
      if (prev === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prev;
    }
  });

  it('subscribe(feed) 후 publishFeedItem → 클라이언트 수신 (seq 보존)', async () => {
    const slug = uniqueSlug('ws-feed');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);

    c.ws.send(
      JSON.stringify({
        type: 'subscribe',
        channels: [{ kind: 'feed', eventSlug: slug }],
      }),
    );
    // 구독 반영 후 발행
    await new Promise((r) => setTimeout(r, 100));
    await pub.publishFeedItem(slug, {
      at: new Date().toISOString(),
      kind: 'flag_solved',
      text: 'stub-alpha solved ws-test',
      teamSlug: 'stub-alpha',
      challengeSlug: 'ws-test',
      points: 100,
    });

    const msg = await waitFor(
      () => c.messages.find((m) => m.type === 'feed'),
      (m) => m !== undefined,
    );
    expect(msg.eventSlug).toBe(slug);
    expect(msg.seq).toBe(1);
    const item = msg.item as Record<string, unknown>;
    expect(item.text).toBe('stub-alpha solved ws-test');
    expect(typeof item.id).toBe('string');
    await c.close();
  });

  it('unsubscribe 후 같은 채널 메시지 미수신', async () => {
    const slug = uniqueSlug('ws-unsub');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);

    c.ws.send(
      JSON.stringify({
        type: 'subscribe',
        channels: [{ kind: 'feed', eventSlug: slug }],
      }),
    );
    await new Promise((r) => setTimeout(r, 100));
    await pub.publishFeedItem(slug, {
      at: new Date().toISOString(),
      kind: 'system',
      text: 'before-unsub',
    });
    await waitFor(
      () => c.messages.find((m) => m.type === 'feed'),
      (m) => m !== undefined,
    );

    c.ws.send(
      JSON.stringify({
        type: 'unsubscribe',
        channels: [{ kind: 'feed', eventSlug: slug }],
      }),
    );
    await new Promise((r) => setTimeout(r, 100));
    await pub.publishFeedItem(slug, {
      at: new Date().toISOString(),
      kind: 'system',
      text: 'after-unsub',
    });
    await new Promise((r) => setTimeout(r, 400));
    const feeds = c.messages.filter((m) => m.type === 'feed');
    expect(feeds).toHaveLength(1);
    expect((feeds[0].item as Record<string, unknown>).text).toBe('before-unsub');
    await c.close();
  });

  it('submit → onSubmit 호출 (인증 컨텍스트 전달) + ack 수신', async () => {
    const slug = uniqueSlug('ws-submit');
    const calls: Array<{
      eventSlug: string;
      challengeSlug: string;
      req: SubmitFlagRequest;
      auth: WsAuthContext;
    }> = [];
    await startApp({
      onSubmit: async (eventSlug, challengeSlug, req, auth) => {
        calls.push({ eventSlug, challengeSlug, req, auth });
        return {
          ok: true,
          submission: { id: 'sub-1', payload: req.payload, result: 'correct' },
        };
      },
    });
    const token = signWsToken(TEST_SECRET, { sub: 'user-42', teamId: 'team-7' });
    const c = await newClient(slug, token);
    await waitForSnapshot(c);

    const submission: SubmitFlagRequest = {
      idempotencyKey: 'idem-1',
      payload: 'flag{ws_test}',
    };
    c.ws.send(
      JSON.stringify({
        type: 'submit',
        requestId: 'req-1',
        challengeSlug: 'hello-ctf',
        submission,
      }),
    );
    const ack = await waitFor(
      () => c.messages.find((m) => m.type === 'ack'),
      (m) => m !== undefined,
    );
    expect(ack.requestId).toBe('req-1');
    expect(ack.ok).toBe(true);
    expect((ack.submission as Record<string, unknown>).id).toBe('sub-1');
    expect(calls).toHaveLength(1);
    expect(calls[0].eventSlug).toBe(slug);
    expect(calls[0].challengeSlug).toBe('hello-ctf');
    expect(calls[0].req).toEqual(submission);
    // 인증 컨텍스트: 토큰 클레임 그대로 전달
    expect(calls[0].auth.userId).toBe('user-42');
    expect(calls[0].auth.teamId).toBe('team-7');
    expect(calls[0].auth.claims.sub).toBe('user-42');
    await c.close();
  });

  it('onSubmit 없으면 submit ack는 ok:false + not_configured', async () => {
    const slug = uniqueSlug('ws-noop');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);

    c.ws.send(
      JSON.stringify({
        type: 'submit',
        requestId: 'req-2',
        challengeSlug: 'hello-ctf',
        submission: { idempotencyKey: 'idem-2', payload: 'flag{x}' },
      }),
    );
    const ack = await waitFor(
      () => c.messages.find((m) => m.type === 'ack'),
      (m) => m !== undefined,
    );
    expect(ack.requestId).toBe('req-2');
    expect(ack.ok).toBe(false);
    expect((ack.error as Record<string, unknown>).code).toBe('not_configured');
    await c.close();
  });

  it('submit 레이트 리밋: 분당 상한 초과 → ack rate_limited', async () => {
    const slug = uniqueSlug('ws-rl');
    await startApp({
      submissionsPerMin: 2,
      onSubmit: async () => ({ ok: true, submission: { id: 's' } }),
    });
    const c = await newClient(slug);
    await waitForSnapshot(c);

    const send = (requestId: string) =>
      c.ws.send(
        JSON.stringify({
          type: 'submit',
          requestId,
          challengeSlug: 'hello-ctf',
          submission: { idempotencyKey: requestId, payload: 'flag{x}' },
        }),
      );

    // 1건: 통과
    send('rl-1');
    let ack = await waitFor(() => c.messages.find((m) => m.type === 'ack'), (m) => m !== undefined);
    expect(ack.ok).toBe(true);
    // 2건: 통과
    send('rl-2');
    ack = await waitFor(
      () => c.messages.filter((m) => m.type === 'ack')[1],
      (m) => m !== undefined,
    );
    expect(ack.ok).toBe(true);
    // 3건: 상한(2/min) 초과 → rate_limited
    send('rl-3');
    ack = await waitFor(
      () => c.messages.filter((m) => m.type === 'ack')[2],
      (m) => m !== undefined,
    );
    expect(ack.ok).toBe(false);
    expect((ack.error as Record<string, unknown>).code).toBe('rate_limited');
    await c.close();
  });

  it('메시지당 채널 수 상한(20) 초과 → 에러', async () => {
    const slug = uniqueSlug('ws-chmsg');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);

    const channels = Array.from({ length: 25 }, (_, i) => ({
      kind: 'feed' as const,
      eventSlug: `chan-${i}-feed`,
    }));
    c.ws.send(JSON.stringify({ type: 'subscribe', channels }));
    const err = await waitFor(
      () => c.messages.find((m) => m.type === 'error'),
      (m) => m !== undefined,
    );
    expect(String(err.message)).toContain('too many channels');
    await c.close();
  });

  it('연결당 총 채널 수 상한(50) 도달 → 에러', async () => {
    const slug = uniqueSlug('ws-chconn');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);

    // 메시지 3개 × 20개 고유 슬러그 = 60개 시도 → 50 도달 시 에러
    for (let batch = 0; batch < 3; batch++) {
      const channels = Array.from({ length: 20 }, (_, i) => ({
        kind: 'feed' as const,
        eventSlug: `conn-ch-${batch}-${i}`,
      }));
      c.ws.send(JSON.stringify({ type: 'subscribe', channels }));
    }
    const err = await waitFor(
      () => c.messages.find((m) => m.type === 'error' && String(m.message).includes('channel cap')),
      (m) => m !== undefined,
      3000,
    );
    expect(String(err.message)).toContain('channel cap');
    await c.close();
  });

  it('연결당 메시지 상한 초과 → too_many_messages 에러 (연결 유지)', async () => {
    const slug = uniqueSlug('ws-msgcap');
    await startApp({ maxMessagesPerMin: 3 });
    const c = await newClient(slug);
    await waitForSnapshot(c);

    // 상한(3/min)보다 많은 메시지 전송 — 초과분은 에러 응답
    for (let i = 0; i < 4; i++) {
      c.ws.send(
        JSON.stringify({
          type: 'subscribe',
          channels: [{ kind: 'feed', eventSlug: slug }],
        }),
      );
    }
    const err = await waitFor(
      () =>
        c.messages.find(
          (m) => m.type === 'error' && String(m.message).includes('too_many_messages'),
        ),
      (m) => m !== undefined,
    );
    expect(String(err.message)).toContain('too_many_messages');
    // 연결은 유지됨 (close 없음): 이후에도 메시지 수신 가능
    expect(c.ws.readyState).not.toBe(WebSocket.CLOSED);
    await c.close();
  });

  it('슬러그 패턴 위반 채널 subscribe → 에러', async () => {
    const slug = uniqueSlug('ws-badslug');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);

    c.ws.send(
      JSON.stringify({
        type: 'subscribe',
        channels: [{ kind: 'feed', eventSlug: 'Bad Slug!!' }],
      }),
    );
    const err = await waitFor(
      () => c.messages.find((m) => m.type === 'error'),
      (m) => m !== undefined,
    );
    expect(String(err.message)).toContain('eventSlug');
    await c.close();
  });

  it('maxPayload(64KB) 초과 메시지 → 연결 종료', async () => {
    const slug = uniqueSlug('ws-big');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);

    const big = JSON.stringify({ type: 'subscribe', channels: [], pad: 'x'.repeat(70 * 1024) });
    const closed = new Promise<void>((resolve) => {
      c.ws.onclose = () => resolve();
      c.ws.onerror = () => resolve();
    });
    c.ws.send(big);
    await Promise.race([closed, new Promise((r) => setTimeout(r, 2000))]);
    // 1009(message too big)로 종료 — CLOSING(2)/CLOSED(3) 모두 허용
    expect([WebSocket.CLOSING, WebSocket.CLOSED]).toContain(c.ws.readyState);
    await c.close();
  });

  it('잘못된 JSON → error 메시지 (연결 유지)', async () => {
    const slug = uniqueSlug('ws-badjson');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);

    c.ws.send('not-json{{{');
    const msg = await waitFor(
      () => c.messages.find((m) => m.type === 'error'),
      (m) => m !== undefined,
    );
    expect(msg.message).toBeTruthy();
    // 연결 유지 확인: 이후 유효 메시지에 응답
    c.ws.send(
      JSON.stringify({
        type: 'submit',
        requestId: 'after-bad',
        challengeSlug: 'c1',
        submission: { idempotencyKey: 'k', payload: 'flag{y}' },
      }),
    );
    const ack = await waitFor(
      () => c.messages.find((m) => m.type === 'ack'),
      (m) => m !== undefined,
    );
    expect(ack.requestId).toBe('after-bad');
    await c.close();
  });
});