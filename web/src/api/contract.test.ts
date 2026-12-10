// @vitest-environment node
/**
 * REST/WS 계약 테스트 — 목 fetch가 아닌 실제 buildApp 대상.
 *
 * 실제 서버(Fastify + Drizzle/Postgres + Redis, fake 엔진)를 띄우고,
 * 웹 API 클라이언트의 fetch를 app.inject 브리지로 연결해 클라이언트의
 * 언랩/정규화 로직이 서버 실제 응답 형식과 맞는지 검증한다.
 *
 * 인프라: Stream A의 Docker 컨테이너(flagstorm-a-pg:5433, flagstorm-a-redis:6380)
 * — web/vitest.config.ts의 globalSetup이 부트스트랩(멱등)한다.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import type { Event } from '@flagstorm/shared';
import { buildApp } from '@server-src/app';
import { createDb } from '@server-src/db/client';
import { LedgerStore } from '@server-src/ledger/store';
import { mapScoringEvent } from '@server-src/api/mappers';
import { registerWs } from '@server-src/realtime/ws';
import {
  createFakeRulesEvaluator,
  FakeJeopardyEngine,
  FakeLeaderboard,
  FakePublisher,
} from '@server-test/fakes';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from '@server-test/infra';
import { api } from './client';
import { eventSocketUrl } from '../hooks/useEventSocket';

const SESSION_SECRET = 'contract-test-session-secret-0123456789';
const EVENT_FLAG_SECRET = 'contract-test-event-flag-secret-01';

let app: FastifyInstance;
let redis: Redis;
let dbEnd: () => Promise<void>;
/** 브리지 fetch가 주입할 현재 세션 토큰 (테스트 중 전환 가능) */
let authToken = '';
let primaryUserEmail = '';
const eventSlug = `contract-${randomUUID().slice(0, 8)}`;
let createdEvent: Event;
let challengeId = '';
/** 멱등 재시도 테스트용 — 플래그 제출 테스트에서 채워진다 */
let flagSubmitKey = '';
let flagSubmitId = '';

/** 웹 클라이언트의 fetch를 실제 Fastify 앱(inject)으로 연결하는 브리지 */
function installFetchBridge(): void {
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      const res = await app.inject({
        method: (init?.method ?? 'GET') as 'GET',
        url: `${url.pathname}${url.search}`,
        headers: { authorization: `Bearer ${authToken}` },
        payload: init?.body !== undefined ? JSON.parse(String(init.body)) : undefined,
      });
      return {
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        text: async () => res.body,
      } as Response;
    },
  );
}

beforeAll(async () => {
  const db = createDb(TEST_DATABASE_URL);
  redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
  const ledgerStore = new LedgerStore(db);
  const leaderboard = new FakeLeaderboard();

  app = buildApp(
    {
      db,
      redis,
      ledger: {
        append: async (drafts) =>
          (await ledgerStore.append(drafts)).map(mapScoringEvent),
      },
      jeopardyEngine: new FakeJeopardyEngine(),
      rulesEvaluator: createFakeRulesEvaluator(),
      publisher: new FakePublisher(),
      leaderboard,
    },
    {
      sessionSecret: SESSION_SECRET,
      eventFlagSecret: EVENT_FLAG_SECRET,
      logLevel: 'silent',
    },
  );
  // WS 게이트웨이 등록 (빌드된 앱에 플러그인 추가 후 ready)
  await registerWs(app, { redis, leaderboard, authSecret: SESSION_SECRET });
  await app.ready();

  dbEnd = () => db.$client.end();

  // 주 테스트 사용자 등록 (클라이언트 자체로 — register 계약도 함께 검증)
  primaryUserEmail = `contract-${randomUUID().slice(0, 8)}@test.flagstorm`;
  installFetchBridge();
  const registered = await api.register({
    email: primaryUserEmail,
    password: 'Password123!',
    displayName: 'Contract User',
    locale: 'ko',
  });
  authToken = registered.token;

  // POST /events는 organizer/admin 역할을 요구한다 (server/src/api/events.ts —
  // 보안 라운드2 F4). 신규 등록 사용자의 기본 역할은 'player'(DB 기본값,
  // db/schema.ts)이므로 테스트 사용자를 organizer로 승격한다. auth preHandler가
  // 요청마다 DB에서 req.user를 조회하므로 DB 역할 변경은 후속 요청에 즉시
  // 반영된다 (재로그인 불필요).
  await db.$client.query(
    "UPDATE users SET role = 'organizer' WHERE email = $1",
    [primaryUserEmail],
  );
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  redis.disconnect();
  await dbEnd();
});

describe('REST 계약 — 실제 buildApp 응답 ↔ 웹 클라이언트 언랩', () => {
  it('GET /auth/me — {user} 래핑 언랩 후 User 반환', async () => {
    const me = await api.me();
    expect(me.id).toBeTruthy();
    expect(me.email).toBe(primaryUserEmail);
    expect(me.locale).toBe('ko');
    // 언랩 실패 시 {user:{...}} 형태가 그대로 통과 — 회귀 방지 단정
    expect((me as unknown as { user?: unknown }).user).toBeUndefined();
  });

  it('POST /events → Event, GET /events → {events} 언랩', async () => {
    createdEvent = await api.createEvent({
      slug: eventSlug,
      name: 'Contract CTF 2026',
      modes: ['jeopardy', 'koth'],
      defaultLocale: 'ko',
      description: '계약 테스트용 대회',
    });
    expect(createdEvent.slug).toBe(eventSlug);
    // M1 백엔드 갭 픽스: 새 이벤트 생성 기본 상태는 'published' (참가자 즉시
    // 노출 — server/src/api/events.ts POST /events). 운영자는 PATCH로 전이 조정.
    expect(createdEvent.status).toBe('published');
    // mergeEventConfig 기본값 병합 확인
    expect(createdEvent.config.rateLimits.submissionsPerMinPerTeam).toBe(60);
    expect(createdEvent.config.teamPlay).toBe('team');

    const list = await api.listEvents();
    expect(Array.isArray(list)).toBe(true);
    const found = list.find((e) => e.slug === eventSlug);
    expect(found).toBeDefined();
    expect(found?.name).toBe('Contract CTF 2026');
  });

  it('GET /events/:slug — 단수 Event (래핑 없음)', async () => {
    const fetched = await api.getEvent(eventSlug);
    expect(fetched).toMatchObject({ slug: eventSlug, name: 'Contract CTF 2026' });
    expect(fetched.modes).toEqual(['jeopardy', 'koth']);
  });

  it('팀 — POST 단수 Team, GET {teams} 언랩, join은 {team,member}에서 team 언랩', async () => {
    const team = await api.createTeam(eventSlug, { name: 'Contract Team' });
    expect(team).toMatchObject({ name: 'Contract Team' });
    expect(team.joinCode).toHaveLength(8);

    const teams = await api.listTeams(eventSlug);
    expect(Array.isArray(teams)).toBe(true);
    expect(teams.some((t) => t.id === team.id)).toBe(true);

    // 두 번째 사용자가 join code로 참여 — 응답 {team, member} 언랩 검증
    const user2 = await api.register({
      email: `contract2-${randomUUID().slice(0, 8)}@test.flagstorm`,
      password: 'Password123!',
      displayName: 'Contract User 2',
    });
    const previous = authToken;
    authToken = user2.token;
    try {
      const joined = await api.joinTeam(eventSlug, { joinCode: team.joinCode });
      expect(joined.id).toBe(team.id);
      expect(joined.name).toBe('Contract Team');
    } finally {
      authToken = previous;
    }
  });

  it('문제 CRUD — POST 단수 Challenge, GET {challenges} 언랩 + 파생 필드', async () => {
    const challenge = await api.createChallenge(eventSlug, {
      slug: 'easy-web',
      title: 'Easy Web',
      description: 'Find the **flag** in `headers`',
      category: 'web',
      points: 150,
      config: {
        flag: { type: 'static', value: 'FLAG{contract_test}' },
        hints: [{ id: 'h1', text: 'Look at the response headers', cost: 20 }],
        decay: { type: 'none' },
      },
    });
    expect(challenge).toMatchObject({
      slug: 'easy-web',
      title: 'Easy Web',
      category: 'web',
      points: 150,
    });
    challengeId = challenge.id;

    const list = await api.listChallenges(eventSlug);
    expect(Array.isArray(list)).toBe(true);
    const found = list.find((c) => c.id === challenge.id);
    expect(found).toBeDefined();
    // 서버 파생 필드 (목록 뷰) — 팀 소속 사용자이므로 myStatus 파생
    expect(found?.solveCount).toBe(0);
    expect(found?.myStatus).toBe('unsolved');
    // config 왕복
    expect(found?.config.flag).toMatchObject({ type: 'static' });
    expect(found?.config.hints).toHaveLength(1);
  });

  it('이벤트 상태 전이 — PATCH /status, 잘못된 전이는 409 ApiError', async () => {
    const published = await api.updateEventStatus(eventSlug, 'published');
    expect(published.status).toBe('published');

    const live = await api.updateEventStatus(eventSlug, 'live');
    expect(live.status).toBe('live');

    // live → draft는 EVENT_STATUS_TRANSITIONS상 허용 전이 아님 (scoring/finished만)
    await expect(api.updateEventStatus(eventSlug, 'draft')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('플래그 제출 — SubmitFlagResponse (submission/scoringEvents/teamScoreAfter)', async () => {
    flagSubmitKey = `contract-submit-${randomUUID()}`;
    const res = await api.submitFlag(eventSlug, challengeId, {
      idempotencyKey: flagSubmitKey,
      payload: 'FLAG{contract_test}',
    });
    expect(res.submission.id).toBeTruthy();
    flagSubmitId = res.submission.id;
    expect(res.submission.result).toBe('correct');
    expect(res.submission.pointsAwarded).toBeGreaterThan(0);
    expect(Array.isArray(res.scoringEvents)).toBe(true);
    expect(res.scoringEvents.length).toBeGreaterThan(0);
    expect(typeof res.teamScoreAfter).toBe('number');
    expect(res.teamScoreAfter).toBeGreaterThan(0);
  });

  it('멱등 재시도 — 같은 idempotencyKey 재전송 시 동일 제출 반환 (재채점 없음)', async () => {
    // 서버 계약: (team, challenge, idempotencyKey) 충돌 시 기존 제출 반환
    const replay = await api.submitFlag(eventSlug, challengeId, {
      idempotencyKey: flagSubmitKey,
      payload: 'FLAG{contract_test}',
    });
    // 동일 제출 반환
    expect(replay.submission.id).toBe(flagSubmitId);
    // 재생 응답은 채점 이벤트를 재반환하지 않음 (서버: scoringEvents: [])
    expect(replay.scoringEvents).toEqual([]);
    expect(typeof replay.teamScoreAfter).toBe('number');
  });

  it('힌트 구매 — {submission, scoringEvents, teamScoreAfter} 응답', async () => {
    const res = await api.buyHint(eventSlug, challengeId, 'h1');
    expect(res.submission.kind).toBe('hint_purchase');
    expect(res.submission.result).toBe('correct');
    expect(Array.isArray(res.scoringEvents)).toBe(true);
    expect(typeof res.teamScoreAfter).toBe('number');
  });

  it('공지 — POST 단수 Announcement, GET {announcements} 언랩', async () => {
    const created = await api.createAnnouncement(eventSlug, {
      title: '대회 시작',
      body: '모두 화이팅',
      priority: 'info',
    });
    expect(created).toMatchObject({ title: '대회 시작', priority: 'info' });

    const list = await api.listAnnouncements(eventSlug);
    expect(Array.isArray(list)).toBe(true);
    expect(list.some((a) => a.id === created.id)).toBe(true);
  });

  it('리더보드 — LeaderboardResponse (래핑 없음), 제출 후 점수 반영', async () => {
    const lb = await api.getLeaderboard(eventSlug);
    expect(lb.eventId).toBeTruthy();
    expect(typeof lb.updatedAt).toBe('string');
    expect(Array.isArray(lb.entries)).toBe(true);
    // 제출/힌트 구매로 점수가 쌓았어야 한다
    expect(lb.entries.length).toBeGreaterThan(0);
    const top = lb.entries[0];
    expect(top.rank).toBe(1);
    expect(typeof top.total).toBe('number');
    expect(top.breakdown).toBeDefined();
  });

  it('오류 정규화 — 존재하지 않는 이벤트는 404 ApiError', async () => {
    await expect(api.getEvent(`missing-${randomUUID().slice(0, 8)}`)).rejects.toMatchObject({
      status: 404,
    });
  });

  it('DELETE 문제 — 204 빈 본문, soft delete(archived)로 상태 전환', async () => {
    const extra = await api.createChallenge(eventSlug, {
      slug: 'to-delete',
      title: 'To Delete',
      description: '삭제 대상',
      category: 'misc',
      points: 50,
    });
    await expect(api.deleteChallenge(eventSlug, extra.id)).resolves.toBeUndefined();
    // 서버 계약: 부드러운 삭제 — 목록에서 제거가 아니라 status 'archived'로 전환
    const list = await api.listChallenges(eventSlug);
    const deleted = list.find((c) => c.id === extra.id);
    expect(deleted?.status).toBe('archived');
  });
});

describe('WS 계약 — 토큰 쿼리 인증 + 익명 관전 + 초기 스냅샷', () => {
  let port = 0;

  beforeAll(async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    port = Number(new URL(address).port);
  });

  /** WS 핸드셰이크 성공(open)을 기다린다 — 실패 시 reject */
  function waitForOpen(ws: WebSocket): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('ws open timeout'));
      }, 8000);
      function cleanup() {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
      }
      function onOpen() {
        cleanup();
        resolve();
      }
      function onError() {
        cleanup();
        reject(new Error('ws error (handshake rejected)'));
      }
      function onClose() {
        cleanup();
        reject(new Error('ws closed before open (handshake rejected)'));
      }
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });
  }

  /** 첫 서버 메시지를 기다린다 (초기 스냅샷) */
  function waitForMessage(ws: WebSocket): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('ws message timeout'));
      }, 8000);
      function cleanup() {
        clearTimeout(timer);
        ws.removeEventListener('message', onMessage);
        ws.removeEventListener('error', onError);
      }
      function onMessage(ev: MessageEvent) {
        cleanup();
        resolve(JSON.parse(String(ev.data)));
      }
      function onError() {
        cleanup();
        reject(new Error('ws error while waiting message'));
      }
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
    });
  }

  it('?token= 쿼리로 인증 연결 + 초기 리더보드 스냅샷 수신', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?event=${eventSlug}&token=${encodeURIComponent(authToken)}`,
    );
    try {
      await waitForOpen(ws);
      const first = await waitForMessage(ws);
      expect(first).toMatchObject({ type: 'leaderboard', eventSlug });
      expect(Array.isArray((first as { entries: unknown }).entries)).toBe(true);
    } finally {
      ws.close();
    }
  });

  it('웹 클라이언트가 구성하는 eventSocketUrl 형식으로 실제 서버에 연결', async () => {
    const url = eventSocketUrl(
      eventSlug,
      { protocol: 'http:', host: `127.0.0.1:${port}` },
      authToken,
    );
    const ws = new WebSocket(url);
    try {
      await waitForOpen(ws);
      const first = await waitForMessage(ws);
      expect((first as { type: string }).type).toBe('leaderboard');
    } finally {
      ws.close();
    }
  });

  it('토큰 없으면 익명 읽기 전용 연결 허용 (공개 관전)', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?event=${eventSlug}`);
    try {
      await waitForOpen(ws);
      const first = await waitForMessage(ws);
      expect((first as { type: string }).type).toBe('leaderboard');
    } finally {
      ws.close();
    }
  });

  it('잘못된 토큰이면 연결 거부 (401 — open 없이 실패)', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?event=${eventSlug}&token=invalid.token.here`,
    );
    await expect(waitForOpen(ws)).rejects.toThrow();
    ws.close();
  });
});