/**
 * 통합 테스트 — WebSocket 게이트웨이 (실제 Docker Redis 6382 + 실제 Fastify 서버).
 * 리더보드는 계약 기반 인메모리 스텁 사용 (leaderboard.ts는 별도 테스트에서 검증).
 * 클라이언트는 Node 22 글로벌 WebSocket (undici).
 *
 * 보안 커버리지: 미인증 401, 잘못된/만료 서명 401, submit 레이트 리밋,
 * onSubmit 인증 컨텍스트 전달, 메시지당/연결당 채널 상한, 슬러그 패턴, maxPayload.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { get as httpGet } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { WebSocket as WsClient } from 'ws';
import type {
  Announcement,
  LeaderboardEntry,
  LeaderboardService,
  SubmitFlagRequest,
} from '@flagstorm/shared';
import {
  maskTokenInUrl,
  registerWs,
  signWsToken,
  type RegisterWsOptions,
  type WsAuthContext,
} from '../../src/realtime/ws.js';
import { createRedisPublisher, rtChannel } from '../../src/realtime/redis-publisher.js';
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

/**
 * 서버 WS 구독자가 rt 채널을 Redis에서 실제 구독할 때까지 폴링한다.
 * 고정 sleep(100~150ms)은 부하 시 SUBSCRIBE 왕복보다 일찍 깨어나
 * publish가 구독 반영 전에 유실되는 flake 원인이 된다 — PUBSUB CHANNELS
 * 관측으로 경합을 제거한다 (서버는 공유 redis를 duplicate한 전용 구독자로
 * 구독하므로, 테스트 클라이언트에서 전역 채널 상태가 관측된다).
 */
async function waitForServerSubscription(
  redis: Redis,
  channel: string,
  timeoutMs = 5000,
): Promise<void> {
  await waitFor(
    async () => (await redis.pubsub('channels')) as string[],
    (channels) => channels.includes(channel),
    timeoutMs,
    25,
  );
}

/** unsubscribe 처리 완료(채널 구독 해제)까지 폴링 — 재구독 경합 제거용 */
async function waitForServerUnsubscription(
  redis: Redis,
  channel: string,
  timeoutMs = 5000,
): Promise<void> {
  await waitFor(
    async () => (await redis.pubsub('channels')) as string[],
    (channels) => !channels.includes(channel),
    timeoutMs,
    25,
  );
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
    const c = await connectClient(
      port,
      slug,
      token ?? signWsToken(TEST_SECRET, { sub: 'user-1', role: 'player', teamId: 'team-1' }),
    );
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

  it('토큰 없으면 익명 읽기 전용 연결 허용 (스냅샷 + subscribe/수신)', async () => {
    const slug = uniqueSlug('ws-anon');
    await startApp({});
    // 토큰 없이 연결 (관전 화면)
    const c = await connectClient(port, slug);
    openClients.push(c);
    const msg = await waitFor(() => c.messages[0], (m) => m.type === 'leaderboard');
    expect(msg.eventSlug).toBe(slug);
    expect(msg.entries).toEqual(stubEntries);

    // 익명도 채널 구독/수신 가능
    c.ws.send(
      JSON.stringify({ type: 'subscribe', channels: [{ kind: 'feed', eventSlug: slug }] }),
    );
    await waitForServerSubscription(redis, rtChannel(slug, 'feed'));
    await pub.publishFeedItem(slug, {
      at: new Date().toISOString(),
      kind: 'system',
      text: 'anon spectator feed',
    });
    const feed = await waitFor(
      () => c.messages.find((m) => m.type === 'feed'),
      (m) => m !== undefined,
    );
    expect((feed.item as Record<string, unknown>).text).toBe('anon spectator feed');
    await c.close();
  });

  it('익명 연결 submit → ack error code unauthorized', async () => {
    const slug = uniqueSlug('ws-anon-submit');
    await startApp({ onSubmit: async () => ({ ok: true, submission: { id: 's' } }) });
    const c = await connectClient(port, slug); // 토큰 없음 → 익명
    openClients.push(c);
    await waitForSnapshot(c);
    c.ws.send(
      JSON.stringify({
        type: 'submit',
        requestId: 'anon-1',
        challengeSlug: 'hello-ctf',
        submission: { idempotencyKey: 'anon-k', payload: 'flag{anon}' },
      }),
    );
    const ack = await waitFor(
      () => c.messages.find((m) => m.type === 'ack'),
      (m) => m !== undefined,
    );
    expect(ack.requestId).toBe('anon-1');
    expect(ack.ok).toBe(false);
    expect((ack.error as Record<string, unknown>).code).toBe('unauthorized');
    await c.close();
  });

  it('잘못된 서명 토큰 → 401, 만료 토큰 → 401', async () => {
    await startApp({});
    const slug = uniqueSlug('ws-badtok');
    // 다른 시크릿으로 서명 → 서명 검증 실패
    const wrongSig = signWsToken('wrong-secret-entirely-different', { sub: 'u1', role: 'player' });
    expect(await rawGet(port, `/ws?event=${slug}&token=${encodeURIComponent(wrongSig)}`)).toBe(401);
    // 만료 (exp: 과거, 구조는 유효)
    const expired = signWsToken(TEST_SECRET, {
      sub: 'u1',
      role: 'player',
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    expect(await rawGet(port, `/ws?event=${slug}&token=${encodeURIComponent(expired)}`)).toBe(401);
    // 역할 누락 토큰 (Stream A 검증: role 필수) → 401
    const noRole = signWsToken(TEST_SECRET, { sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 });
    expect(await rawGet(port, `/ws?event=${slug}&token=${encodeURIComponent(noRole)}`)).toBe(401);
    // 유효 토큰 → WebSocket 클라이언트로 연결 성공 검증
    const valid = signWsToken(TEST_SECRET, { sub: 'u1', role: 'player', teamId: 't1' });
    const c = await connectClient(port, slug, valid);
    await waitForSnapshot(c);
    await c.close();
  });

  it('flagstorm_session 쿠키 인증 — REST와 동일 쿠키명으로 WS 연결 성공', async () => {
    const slug = uniqueSlug('ws-cookie');
    await startApp({});
    const token = signWsToken(TEST_SECRET, {
      sub: 'cookie-user',
      role: 'player',
      teamId: 'team-c',
    });
    // 쿠키 기반 연결은 헤더 설정이 필요해 ws 패키지 클라이언트 사용
    const sock = new WsClient(`ws://127.0.0.1:${port}/ws?event=${slug}`, {
      headers: { Cookie: `flagstorm_session=${token}` },
    });
    const msgs: Array<Record<string, unknown>> = [];
    sock.on('message', (d: Buffer | ArrayBuffer | Buffer[]) => {
      msgs.push(JSON.parse(String(Array.isArray(d) ? Buffer.concat(d) : d)) as Record<string, unknown>);
    });
    await new Promise<void>((resolve, reject) => {
      sock.once('open', () => resolve());
      sock.once('error', reject);
      const t = setTimeout(() => reject(new Error('cookie connect timeout')), 3000);
      t.unref?.();
    });
    const msg = await waitFor(
      () => msgs.find((m) => m.type === 'leaderboard'),
      (m) => m !== undefined,
    );
    expect(msg.eventSlug).toBe(slug);
    // 역검증: 잘못된 서명의 토큰을 같은 쿠키명으로 보내면 401로 거부
    // (참고: 쿠키가 아예 없으면 익명 읽기 전용 연결로 허용된다)
    sock.close();
    await new Promise((r) => setTimeout(r, 100));

    const badToken = signWsToken('wrong-secret-entirely!!', { sub: 'x', role: 'player' });
    const sock2 = new WsClient(`ws://127.0.0.1:${port}/ws?event=${slug}`, {
      headers: { Cookie: `flagstorm_session=${badToken}` },
    });
    const rejected = await new Promise<boolean>((resolve) => {
      sock2.once('open', () => resolve(false));
      sock2.once('error', () => resolve(true));
      const t = setTimeout(() => resolve(false), 3000);
      t.unref?.();
    });
    expect(rejected).toBe(true);
    sock2.close();
  });

  it('admin 채널 role 게이팅: player 거부, organizer는 구독+공지 수신', async () => {
    const slug = uniqueSlug('ws-admingate');
    await startApp({});

    // player 역할 → admin 채널 구독 거부
    const cPlayer = await newClient(slug, signWsToken(TEST_SECRET, { sub: 'p1', role: 'player' }));
    await waitForSnapshot(cPlayer);
    cPlayer.ws.send(
      JSON.stringify({ type: 'subscribe', channels: [{ kind: 'admin', eventSlug: slug }] }),
    );
    const err = await waitFor(
      () => cPlayer.messages.find((m) => m.type === 'error'),
      (m) => m !== undefined,
    );
    expect(String(err.message)).toContain('role');
    await cPlayer.close();

    // organizer 역할 → 구독 성공 + admin 채널(announcement) 수신
    const cOrg = await newClient(slug, signWsToken(TEST_SECRET, { sub: 'o1', role: 'organizer' }));
    await waitForSnapshot(cOrg);
    cOrg.ws.send(
      JSON.stringify({ type: 'subscribe', channels: [{ kind: 'admin', eventSlug: slug }] }),
    );
    // 구독 반영 대기 (고정 sleep 대신 Redis 구독 상태 관측)
    await waitForServerSubscription(redis, rtChannel(slug, 'announcement'));
    await pub.publishAnnouncement(slug, {
      id: 'ann-gate',
      eventId: 'ev',
      title: '게이팅 테스트',
      body: 'b',
      priority: 'info',
      publishedAt: new Date().toISOString(),
      createdBy: 'u',
    });
    const msg = await waitFor(
      () => cOrg.messages.find((m) => m.type === 'announcement'),
      (m) => m !== undefined,
    );
    expect((msg.announcement as Record<string, unknown>).id).toBe('ann-gate');
    await cOrg.close();
  });

  it('event 슬러그 패턴 위반 → 400', async () => {
    await startApp({});
    expect(await rawGet(port, '/ws?event=Bad%20Slug')).toBe(400);
    expect(await rawGet(port, '/ws')).toBe(400);
  });

  it('잘못된 형식 토큰 클라이언트 → 연결 실패 (401)', async () => {
    await startApp({});
    const slug = uniqueSlug('ws-cli-auth');
    // 형식은 맞지만 서명이 유효하지 않은 토큰 → 401 → WS 클라이언트는 실패
    await expect(
      connectClient(port, slug, signWsToken('totally-wrong-secret!!', { sub: 'x', role: 'player' })),
    ).rejects.toThrow();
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
    // 구독 반영 후 발행 (고정 sleep 대신 Redis 구독 상태 관측)
    await waitForServerSubscription(redis, rtChannel(slug, 'feed'));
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
    await waitForServerSubscription(redis, rtChannel(slug, 'feed'));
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
    // 구독 해제 처리 완료까지 대기 후 발행 — 해제를 기다리지 않으면
    // 'after-unsub'가 해제 전에 도착해 flake가 된다.
    await waitForServerUnsubscription(redis, rtChannel(slug, 'feed'));
    await pub.publishFeedItem(slug, {
      at: new Date().toISOString(),
      kind: 'system',
      text: 'after-unsub',
    });
    // Negative 단정 전용 settle 창 — 로컬 Redis pubsub은 밀리초 내 전달되므로
    // 300ms면 충분 (구독 상태 자체는 위에서 결정적으로 확인됨).
    await new Promise((r) => setTimeout(r, 300));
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
    const token = signWsToken(TEST_SECRET, { sub: 'user-42', role: 'organizer', teamId: 'team-7' });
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
    expect(calls[0].auth.role).toBe('organizer');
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

  it('보안 M1: submit 본문 submitSchema 검증 — 필수 키 누락 → validation_error ack (onSubmit 미호출)', async () => {
    const slug = uniqueSlug('ws-valid');
    let onSubmitCalls = 0;
    await startApp({
      onSubmit: async () => {
        onSubmitCalls += 1;
        return { ok: true, submission: { id: 's' } };
      },
    });
    const c = await newClient(slug);
    await waitForSnapshot(c);
    // idempotencyKey 누락 — shallow check는 통과하지만 submitSchema에서 차단
    c.ws.send(
      JSON.stringify({
        type: 'submit',
        requestId: 'v-1',
        challengeSlug: 'ch-1',
        submission: { payload: 'flag{x}' },
      }),
    );
    const ack = await waitFor(() => c.messages.find((m) => m.type === 'ack'), (m) => m !== undefined);
    expect(ack.ok).toBe(false);
    expect((ack.error as Record<string, unknown>).code).toBe('validation_error');
    expect(onSubmitCalls).toBe(0); // 검증 실패는 onSubmit 호출 전 차단
    // 유효 본문은 통과 — onSubmit 호출됨
    c.ws.send(
      JSON.stringify({
        type: 'submit',
        requestId: 'v-2',
        challengeSlug: 'ch-1',
        submission: { idempotencyKey: 'v-2-key', payload: 'flag{x}' },
      }),
    );
    const ack2 = await waitFor(() => c.messages.filter((m) => m.type === 'ack')[1], (m) => m !== undefined);
    expect(ack2.ok).toBe(true);
    expect(onSubmitCalls).toBe(1);
    await c.close();
  });

  it('보안 M-3: loadUserRole 제공 시 토큰 role 클레임 대신 DB 역할로 게이팅 (강등: admin→player)', async () => {
    const slug = uniqueSlug('ws-role-down');
    // DB 재확인 결과 'player' — 토큰은 role:'admin'이지만 게이팅은 DB 역할 기준
    await startApp({ loadUserRole: async () => 'player' });
    const c = await newClient(slug, signWsToken(TEST_SECRET, { sub: 'user-d', role: 'admin' }));
    await waitForSnapshot(c);
    c.ws.send(
      JSON.stringify({ type: 'subscribe', channels: [{ kind: 'admin', eventSlug: slug }] }),
    );
    const err = await waitFor(
      () =>
        c.messages.find(
          (m) => m.type === 'error' && String(m.message).includes('admin channel'),
        ),
      (m) => m !== undefined,
    );
    expect(String(err.message)).toContain('organizer');
    await c.close();
  });

  it('보안 M-3: loadUserRole 제공 시 토큰 role 클레임 대신 DB 역할로 게이팅 (승격: player→organizer)', async () => {
    const slug = uniqueSlug('ws-role-up');
    // DB 재확인 결과 'organizer' — 토큰은 role:'player'이지만 admin 채널 허용
    await startApp({ loadUserRole: async () => 'organizer' });
    const c = await newClient(slug, signWsToken(TEST_SECRET, { sub: 'user-u', role: 'player' }));
    await waitForSnapshot(c);
    c.ws.send(
      JSON.stringify({ type: 'subscribe', channels: [{ kind: 'admin', eventSlug: slug }] }),
    );
    // 구독 성공 = 공지 채널 수신 가능 (거부 에러 없음 + 공지 왕복)
    await waitForServerSubscription(redis, rtChannel(slug, 'announcement'));
    await pub.publishAnnouncement(slug, {
      id: randomUUID(),
      eventId: randomUUID(),
      title: 'role test',
      body: 'b',
      priority: 'info',
      publishedAt: new Date().toISOString(),
      createdBy: 'u',
    } as Announcement);
    const msg = await waitFor(
      () => c.messages.find((m) => m.type === 'announcement'),
      (m) => m !== undefined,
    );
    expect(msg.type).toBe('announcement');
    await c.close();
  });

  it('보안 M-1: 토큰 추출 쿠키 우선 — ?token=과 쿠키가 다르면 쿠키(flagstorm_session) 신원', async () => {
    const slug = uniqueSlug('ws-cookie');
    // resolver가 userId로 역할 구분: 쿠키 토큰(user-admin)→admin, 쿼리 토큰(user-player)→player
    await startApp({
      loadUserRole: async (userId) => (userId === 'user-admin' ? 'admin' : 'player'),
    });
    const adminToken = signWsToken(TEST_SECRET, { sub: 'user-admin', role: 'player' });
    const playerToken = signWsToken(TEST_SECRET, { sub: 'user-player', role: 'player' });
    // 쿼리 ?token=은 player, 쿠키 flagstorm_session은 admin — 쿠키 우선이면 admin 신원
    const ws = new WsClient(`ws://127.0.0.1:${port}/ws?event=${slug}&token=${playerToken}`, {
      headers: { Cookie: `flagstorm_session=${adminToken}` },
    });
    const messages: Array<Record<string, unknown>> = [];
    ws.on('message', (data) => {
      messages.push(JSON.parse(String(data)) as Record<string, unknown>);
    });
    const client: TestClient = {
      ws: ws as unknown as WebSocket,
      messages,
      // 이중 close 안전 — 이미 닫힌 소켓은 'close' 이벤트가 재발화하지 않으므로
      // 타임아웃 폴백으로 후속 close 후킹(테스트 끝 정리의 이중 close)이 행잉하지 않는다
      close: () =>
        new Promise((resolve) => {
          const t = setTimeout(resolve, 1000);
          t.unref?.();
          ws.on('close', () => {
            clearTimeout(t);
            resolve();
          });
          ws.close();
        }),
    };
    openClients.push(client);
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', () => reject(new Error('ws connect error (upgrade rejected)')));
    });
    await waitForSnapshot(client);
    // admin 채널 구독 성공 = 쿠키 신원(user-admin → role admin) 사용
    ws.send(
      JSON.stringify({ type: 'subscribe', channels: [{ kind: 'admin', eventSlug: slug }] }),
    );
    await waitForServerSubscription(redis, rtChannel(slug, 'announcement'));
    await pub.publishAnnouncement(slug, {
      id: randomUUID(),
      eventId: randomUUID(),
      title: 'cookie test',
      body: 'b',
      priority: 'info',
      publishedAt: new Date().toISOString(),
      createdBy: 'u',
    } as Announcement);
    const msg = await waitFor(
      () => messages.find((m) => m.type === 'announcement'),
      (m) => m !== undefined,
    );
    expect(msg.type).toBe('announcement');
    // 부정 확인: admin 채널 거부 에러 없음 (쿼리 신원 player였다면 에러 ack 도착)
    expect(
      messages.find((m) => m.type === 'error' && String(m.message).includes('admin channel')),
    ).toBeUndefined();
    await client.close();
  });

  it('보안 M2: resolveRateLimitIdentity 결과가 레이트 리밋 키 신원 — 연결당 1회 캐시', async () => {
    const slug = uniqueSlug('ws-rlid');
    let resolverCalls = 0;
    await startApp({
      submissionsPerMin: 60,
      resolveRateLimitIdentity: async () => {
        resolverCalls += 1;
        return 'team-fixed-1';
      },
      onSubmit: async () => ({ ok: true, submission: { id: 's' } }),
    });
    const c = await newClient(slug); // 기본 토큰: sub user-1, teamId team-1
    await waitForSnapshot(c);
    const send = (requestId: string) =>
      c.ws.send(
        JSON.stringify({
          type: 'submit',
          requestId,
          challengeSlug: 'ch-1',
          submission: { idempotencyKey: requestId, payload: 'flag{x}' },
        }),
      );
    send('m2-1');
    let ack = await waitFor(() => c.messages.find((m) => m.type === 'ack'), (m) => m !== undefined);
    expect(ack.ok).toBe(true);
    send('m2-2');
    ack = await waitFor(() => c.messages.filter((m) => m.type === 'ack')[1], (m) => m !== undefined);
    expect(ack.ok).toBe(true);
    // 연결당 1회 해석·캐시 — 두 번째 제출에서 재해석 없음
    expect(resolverCalls).toBe(1);
    // 레이트 리밋 키 관측: 신원 = resolver 반환값 (REST와 동일 팀 버킷), 폴백 아님
    const keys = (await redis.keys(`rl:${slug}:*`)) as string[];
    expect(keys).toContain(`rl:${slug}:team-fixed-1:submits`);
    expect(keys).not.toContain(`rl:${slug}:user-1:submits`);
    expect(keys).not.toContain(`rl:${slug}:team-1:submits`);
    await c.close();
  });

  it('FR-R2: subscribe fromSeq — seq >= fromSeq인 피드 항목만 seq 오름차순 재생', async () => {
    const slug = uniqueSlug('ws-gap');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);
    // 사전 발행 3건 (연결 시 스트림이 비어 있었으므로 seq 1, 2, 3) —
    // 미구독 상태의 발행이라 클라이언트는 아직 못 받음 (갭 충전 대상)
    for (let i = 1; i <= 3; i++) {
      await pub.publishFeedItem(slug, {
        at: new Date().toISOString(),
        kind: 'system',
        text: `gap-${i}`,
      });
    }
    // 재연결 시뮬레이션: 클라이언트가 seq 1까지 확인 → fromSeq = lastSeenSeq+1 = 2.
    // 리더보드+피드 복합 구독 — 재생은 feed 채널에서 발동해야 한다.
    c.ws.send(
      JSON.stringify({
        type: 'subscribe',
        channels: [
          { kind: 'leaderboard', eventSlug: slug },
          { kind: 'feed', eventSlug: slug },
        ],
        fromSeq: 2,
      }),
    );
    // seq >= 2 항목만 재생: gap-2, gap-3 (gap-1 제외), seq 오름차순
    const feeds = await waitFor(
      () => c.messages.filter((m) => m.type === 'feed'),
      (m) => m.length >= 2,
    );
    expect(feeds.map((m) => m.seq)).toEqual([2, 3]);
    expect(feeds.map((m) => (m.item as { text?: string }).text)).toEqual(['gap-2', 'gap-3']);
    await c.close();
  });

  it('FR-R2: fromSeq 미지정 — 현행 동작 유지 (재생 없음, 라이브 수신만)', async () => {
    const slug = uniqueSlug('ws-nogap');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);
    // 구독 전 발행 — 미구독이라 유실 (갭 충전 요청이 없으므로 재생도 없음)
    await pub.publishFeedItem(slug, {
      at: new Date().toISOString(),
      kind: 'system',
      text: 'before-sub',
    });
    c.ws.send(
      JSON.stringify({
        type: 'subscribe',
        channels: [{ kind: 'feed', eventSlug: slug }],
      }),
    );
    await waitForServerSubscription(redis, rtChannel(slug, 'feed'));
    // 구독 후 발행 — 라이브 수신
    await pub.publishFeedItem(slug, {
      at: new Date().toISOString(),
      kind: 'system',
      text: 'after-sub',
    });
    const msg = await waitFor(
      () => c.messages.find((m) => m.type === 'feed'),
      (m) => m !== undefined,
    );
    expect((msg.item as { text?: string }).text).toBe('after-sub');
    // 재생 없음: 구독 전 항목 미수신
    expect(
      c.messages.some(
        (m) => m.type === 'feed' && (m.item as { text?: string }).text === 'before-sub',
      ),
    ).toBe(false);
    await c.close();
  });

  it('FR-R2: 비정수/0 이하 fromSeq는 무시 — 재생 없음 (현행과 동일)', async () => {
    const slug = uniqueSlug('ws-badseq');
    await startApp({});
    const c = await newClient(slug);
    await waitForSnapshot(c);
    await pub.publishFeedItem(slug, {
      at: new Date().toISOString(),
      kind: 'system',
      text: 'pre-c',
    });
    // fromSeq 0 (양수 정수 아님) — 재생 무시, 구독+라이브는 정상
    c.ws.send(
      JSON.stringify({
        type: 'subscribe',
        channels: [{ kind: 'feed', eventSlug: slug }],
        fromSeq: 0,
      }),
    );
    await waitForServerSubscription(redis, rtChannel(slug, 'feed'));
    await pub.publishFeedItem(slug, {
      at: new Date().toISOString(),
      kind: 'system',
      text: 'live-c',
    });
    const msg = await waitFor(
      () => c.messages.find((m) => m.type === 'feed'),
      (m) => m !== undefined,
    );
    expect((msg.item as { text?: string }).text).toBe('live-c');
    expect(
      c.messages.some(
        (m) => m.type === 'feed' && (m.item as { text?: string }).text === 'pre-c',
      ),
    ).toBe(false);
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

/** 순수 함수 단위 테스트 — 인프라 불필요 (skipIf 밖) */
describe('maskTokenInUrl (unit)', () => {
  it('?token= 쿼리 파라미터를 마스킹한다 (NFR-6)', () => {
    expect(maskTokenInUrl('/ws?event=demo&token=abc.def.ghi&x=1')).toBe(
      '/ws?event=demo&token=***&x=1',
    );
    expect(maskTokenInUrl('/ws?token=only-one')).toBe('/ws?token=***');
    expect(maskTokenInUrl('/ws?event=demo')).toBe('/ws?event=demo');
    expect(maskTokenInUrl('/ws')).toBe('/ws');
  });
});