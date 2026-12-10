/**
 * Stream A 통합 테스트 헬퍼 — 실제 Postgres/Redis + fake 엔진 조립.
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import type { Event, RegisterRequest, Team } from '@flagstorm/shared';
import { users } from '../src/db/schema.js';
import {
  buildApp,
  type AppDeps,
  type AppOptions,
  type LedgerStoreLike,
} from '../src/app.js';
import { createDb, type Db } from '../src/db/client.js';
import { LedgerStore } from '../src/ledger/store.js';
import { mapScoringEvent } from '../src/api/mappers.js';
import {
  FakeJeopardyEngine,
  FakeLeaderboard,
  FakePublisher,
  createFakeRulesEvaluator,
  type FakeRuleEvent,
  type FakeRuleNotification,
} from './fakes.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './infra.js';

export interface TestContext {
  app: FastifyInstance;
  db: Db;
  redis: Redis;
  /** 실제 LedgerStore(DB 영속) + 행→공유엔티티 어댑터 — 프로덕션과 동일 경로 */
  ledger: LedgerStoreLike;
  jeopardy: FakeJeopardyEngine;
  rules: ReturnType<typeof createFakeRulesEvaluator>;
  publisher: FakePublisher;
  leaderboard: FakeLeaderboard;
  /** createWsSubmitHandler 등 코어 함수 테스트용 조립된 의존성 */
  deps: AppDeps;
  options: AppOptions;
  close: () => Promise<void>;
}

export interface BuildTestAppOptions {
  appOptions?: Partial<AppOptions>;
  ruleEvents?: FakeRuleEvent[];
  ruleNotifications?: FakeRuleNotification[];
  onEventWentLive?: (eventId: string) => void | Promise<void>;
}

/** 실제 인프라(db/redis) + fake 엔진으로 buildApp 조립 */
export async function buildTestApp(
  options: BuildTestAppOptions = {},
): Promise<TestContext> {
  const db = createDb(TEST_DATABASE_URL);
  const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
  // 원장은 실제 LedgerStore 사용 (scoring_events DB 영속 — teamTotal 합산이
  // 프로덕션과 동일하게 동작). FakeLedger는 순수 단위 테스트용으로 fakes.ts에 있다.
  const ledgerStore = new LedgerStore(db);
  const ledger: LedgerStoreLike = {
    append: async (drafts) =>
      (await ledgerStore.append(drafts)).map(mapScoringEvent),
  };
  const jeopardy = new FakeJeopardyEngine();
  const rules = createFakeRulesEvaluator(
    options.ruleEvents,
    options.ruleNotifications,
  );
  const publisher = new FakePublisher();
  const leaderboard = new FakeLeaderboard();
  const options_: AppOptions = {
    sessionSecret: 'test-session-secret-0123456789',
    eventFlagSecret: 'test-event-flag-secret-123456',
    logLevel: 'silent',
    ...options.appOptions,
  };
  const deps: AppDeps = {
    db,
    redis,
    ledger,
    jeopardyEngine: jeopardy,
    rulesEvaluator: rules,
    publisher,
    leaderboard,
    ...(options.onEventWentLive
      ? { onEventWentLive: options.onEventWentLive }
      : {}),
  };
  const app = buildApp(deps, options_);
  await app.ready();
  return {
    app,
    db,
    redis,
    ledger,
    jeopardy,
    rules,
    publisher,
    leaderboard,
    deps,
    options: options_,
    close: async () => {
      await app.close();
      redis.disconnect();
      await db.$client.end();
    },
  };
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
  token: string;
  /** Bearer 인증 헤더 */
  headers: Record<string, string>;
}

/** 랜덤 사용자 등록 (등록 응답의 토큰을 Bearer 헤더로 반환) */
export async function registerUser(
  app: FastifyInstance,
  overrides: Partial<RegisterRequest> = {},
): Promise<TestUser> {
  const password = 'Password123!';
  const email = `user-${randomUUID().slice(0, 8)}@test.flagstorm`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email,
      password,
      displayName: 'Test User',
      ...overrides,
    },
  });
  if (res.statusCode !== 201) {
    throw new Error(`register failed: ${res.statusCode} ${res.body}`);
  }
  const body = res.json() as { user: { id: string; email: string }; token: string };
  return {
    id: body.user.id,
    email: body.user.email,
    password,
    token: body.token,
    headers: { authorization: `Bearer ${body.token}` },
  };
}

/**
 * 사용자를 organizer로 승격한다 (보안 라운드2 F4 — 이벤트 생성은
 * organizer/admin 전용). req.user는 매 요청 DB에서 재해석되므로 등록된
 * 직후의 기존 토큰으로도 즉시 반영된다.
 */
export async function promoteToOrganizer(db: Db, userId: string): Promise<void> {
  await db.update(users).set({ role: 'organizer' }).where(eq(users.id, userId));
}

/** 이벤트를 생성하고 상태 머신을 통해 live로 전이시킨다 (draft→published→live) */
export async function createLiveEvent(
  app: FastifyInstance,
  headers: Record<string, string>,
  slug: string,
  config?: Record<string, unknown>,
): Promise<Event> {
  const create = await app.inject({
    method: 'POST',
    url: '/api/events',
    headers,
    payload: {
      slug,
      name: `Event ${slug}`,
      modes: ['jeopardy'],
      ...(config ? { config } : {}),
    },
  });
  if (create.statusCode !== 201) {
    throw new Error(`create event failed: ${create.statusCode} ${create.body}`);
  }
  for (const status of ['published', 'live']) {
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers,
      payload: { status },
    });
    if (patch.statusCode !== 200) {
      throw new Error(
        `transition to ${status} failed: ${patch.statusCode} ${patch.body}`,
      );
    }
  }
  return create.json() as Event;
}

/** 이벤트에 팀을 생성한다 (생성자가 captain) */
export async function createTeam(
  app: FastifyInstance,
  headers: Record<string, string>,
  eventSlug: string,
  name: string,
): Promise<Team> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/events/${eventSlug}/teams`,
    headers,
    payload: { name },
  });
  if (res.statusCode !== 201) {
    throw new Error(`create team failed: ${res.statusCode} ${res.body}`);
  }
  return res.json() as Team;
}

/** 이벤트에 문제를 생성한다 */
export async function createChallenge(
  app: FastifyInstance,
  headers: Record<string, string>,
  eventSlug: string,
  payload: Record<string, unknown>,
) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/events/${eventSlug}/challenges`,
    headers,
    // 테스트 문제 기본 상태 'published' — 라우트 기본값 'draft'는 비라이터
    // 제출 게이트(FR-J6 문제 상태 검사)에서 404 된다. 명시적 status가 있으면 우선.
    payload: { status: 'published', ...payload },
  });
  if (res.statusCode !== 201) {
    throw new Error(`create challenge failed: ${res.statusCode} ${res.body}`);
  }
  return res.json();
}

/**
 * OS에게 사용 가능한 에페메럴 포트를 할당받는다 (프로바이더 테스트용).
 * `30000 + Math.random() * 10000` 방식은 테스트 간/타 프로세스와의 포트
 * 충돌(EADDRINUSE)이 flake 원인이다 — listen(0)은 OS가 충돌 없는 포트를
 * 고르게 하므로 충돌 확률이 크게 낮다. 반환 후 close하므로 재사용 가능.
 */
export async function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => {
        if (err) reject(err);
        else if (addr && typeof addr === 'object') resolve(addr.port);
        else reject(new Error('pickFreePort: no port assigned'));
      });
    });
  });
}