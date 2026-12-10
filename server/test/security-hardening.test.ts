/**
 * 보안 리뷰 M2-M5 픽스 검증 — 라우트 수준 보안 테스트.
 *
 * 검증 대상 (자동 보안 리뷰 MEDIUM 3건):
 * - F1 fail-open 정규식 검증 (services.ts/events.ts):
 *   a. 설정 시점 — 잘못된 attackEvidenceRegex는 PATCH /events/:slug에서 400
 *   b. 요청 시점 — 잘못된 정규식이 DB에 직심된 경우 공격 제출은 fail-closed
 *      (422)이고 감사 로그에 남는다
 * - F2 training scoping/authz (training.ts):
 *   a. eventSlug 필수 (미지정 400)
 *   b. 이벤트 스코프 문제 조회 (크로스 이벤트 문제 404)
 *   c. 이벤트 상태 게이트 (draft 409)
 *   d. 학습 경로 멤버십 (경로 밖 문제 422)
 *   e. 사용자당 레이트 리밋 (초과 429 + Retry-After + 감사)
 *   f. 스코핑 후 정상 흐름은 그대로 XP 지급 (200)
 * - F3 CSV 수식 주입(engines/training.ts)은 순수 단위 테스트로 분리 커버됨
 *   (test/engines/training.test.ts — serializeTrainingProgressCsv).
 *
 * 보안 라운드2 추가 (commit 보안 리뷰 MEDIUM):
 * - R2-F3 training XP 단정성: 상태 머신이 문제당 XP를 1회씩만 지급
 *   (solve 전이 1회 + reveal 전이 1회) — outcome 재전송은 무급 (ADR-005).
 * - R2-F2 CSV 선행 공백 수식 중화는 test/engines/training.test.ts에서 커버.
 * - R2-F4 이벤트 생성 역할 게이트는 test/events.test.ts에서 커버.
 *
 * 인프라: 실제 PG + 실제 Redis (m5-routes.test.ts와 동일 조립).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { buildApp, type AppDeps, type LedgerStoreLike } from '../src/app.js';
import { createDb, type Db } from '../src/db/client.js';
import { LedgerStore } from '../src/ledger/store.js';
import { mapScoringEvent } from '../src/api/mappers.js';
import { auditLog, events, users } from '../src/db/schema.js';
import {
  FakeJeopardyEngine,
  FakeLeaderboard,
  FakePublisher,
  createFakeRulesEvaluator,
} from './fakes.js';
import {
  createLiveEvent,
  createTeam,
  registerUser,
} from './helpers.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './infra.js';

const SUFFIX = randomUUID().slice(0, 8);

let app: FastifyInstance;
let db: Db;
let redis: Redis;
let organizer: Awaited<ReturnType<typeof registerUser>>;

beforeAll(async () => {
  db = createDb(TEST_DATABASE_URL);
  redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
  const ledgerStore = new LedgerStore(db);
  const ledger: LedgerStoreLike = {
    append: async (drafts) =>
      (await ledgerStore.append(drafts)).map(mapScoringEvent),
  };
  const deps: AppDeps = {
    db,
    redis,
    ledger,
    jeopardyEngine: new FakeJeopardyEngine(),
    rulesEvaluator: createFakeRulesEvaluator(),
    publisher: new FakePublisher(),
    leaderboard: new FakeLeaderboard(),
  };
  app = buildApp(deps, {
    sessionSecret: 'test-session-secret-sec-0123456789',
    eventFlagSecret: 'test-event-flag-secret-m2m5-012345',
    logLevel: 'silent',
  });
  await app.ready();

  organizer = await registerUser(app);
  // organizer 승격 (register 기본값은 player — DB에서 역할 변경)
  await db
    .update(users)
    .set({ role: 'organizer' })
    .where(eq(users.id, organizer.id));
});

afterAll(async () => {
  await app.close();
  redis.disconnect();
  await db.$client.end();
});

/** 이벤트에 문제 1개를 생성하고 id를 반환한다 */
async function seedChallenge(eventSlug: string, tag: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/events/${eventSlug}/challenges`,
    headers: organizer.headers,
    payload: {
      slug: `sec-${tag}-${SUFFIX}`,
      title: `Security ${tag}`,
      description: 'security test challenge',
      category: 'web',
      points: 100,
      config: { flag: { type: 'static', value: `flag{sec-${tag}}` }, hints: [] },
    },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { id: string }).id;
}

/** 학습 경로를 upsert하고 반환한다 */
async function seedTrainingPath(
  eventSlug: string,
  pathSlug: string,
  challengeIds: string[],
): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/events/${eventSlug}/training/paths`,
    headers: organizer.headers,
    payload: {
      slug: pathSlug,
      name: `Security path ${pathSlug}`,
      description: 'security test path',
      difficulty: 'beginner',
      challenges: challengeIds.map((challengeId, i) => ({
        challengeId,
        order: i + 1,
        solutionReveal: { type: 'after_solve' as const },
      })),
    },
  });
  expect(res.statusCode).toBe(200);
}

describe('보안 픽스 F1 — fail-open 정규식 검증 (services.ts/events.ts)', () => {
  it('설정 시점 — 잘못된 attackEvidenceRegex는 PATCH /events/:slug에서 400', async () => {
    const slug = `sec-f1-cfg-${SUFFIX}`;
    await createLiveEvent(app, organizer.headers, slug);

    // 잘못된 정규식 (닫히지 않은 문자 클래스) → 400
    const bad = await app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: organizer.headers,
      payload: {
        config: { attackDefense: { attackEvidenceRegex: '[invalid(' } },
      },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain('attackEvidenceRegex');

    // 잘못된 정규식이 설정에 영속되지 않는다
    const row = await db.query.events.findFirst({
      where: eq(events.slug, slug),
    });
    const cfg = row!.config as { attackDefense?: { attackEvidenceRegex?: string } };
    expect(cfg.attackDefense?.attackEvidenceRegex).not.toBe('[invalid(');

    // 유효한 정규식 → 200
    const good = await app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: organizer.headers,
      payload: {
        config: { attackDefense: { attackEvidenceRegex: '^FLAG\\{.+\\}$' } },
      },
    });
    expect(good.statusCode).toBe(200);
  });

  it('요청 시점 — DB에 직심된 잘못된 정규식은 fail-closed (422) + 감사 로그', async () => {
    const slug = `sec-f1-req-${SUFFIX}`;
    await createLiveEvent(app, organizer.headers, slug);
    const team = await createTeam(app, organizer.headers, slug, `sec-team-${SUFFIX}`);
    const svc = await app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services`,
      headers: organizer.headers,
      payload: { name: 'sec-svc', protocol: 'http', internalPort: 8080 },
    });
    expect(svc.statusCode).toBe(201);

    // 스키마 검증을 우회해 잘못된 정규식을 설정에 직심 (과거 설정 시뮬레이션)
    const row = await db.query.events.findFirst({ where: eq(events.slug, slug) });
    await db
      .update(events)
      .set({
        config: {
          ...(row!.config as Record<string, unknown>),
          attackDefense: {
            ...((row!.config as { attackDefense?: Record<string, unknown> }).attackDefense ?? {}),
            attackEvidenceRegex: '[broken(',
          },
        },
      })
      .where(eq(events.id, row!.id));

    // 공격 제출 — 검증 생략(통과)가 아니라 fail-closed로 거부된다
    const res = await app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/sec-svc/attacks`,
      headers: organizer.headers,
      payload: { idempotencyKey: 'sec-f1-1', payload: 'FLAG{anything}' },
    });
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('attackEvidenceRegex');

    // 관리자가 인지할 수 있는 감사 기록
    const logs = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.eventId, row!.id));
    expect(logs.map((l) => l.action)).toContain('attack.evidence_regex_invalid');
    expect(team.id).toBeTruthy();
  });

  it('요청 시점 — 유효한 정규식은 정상 채점 (fail-closed가 정상 경로를 깨지 않음)', async () => {
    const slug = `sec-f1-ok-${SUFFIX}`;
    await createLiveEvent(app, organizer.headers, slug, {
      attackDefense: { attackEvidenceRegex: '^FLAG\\{.+\\}$' },
    });
    await createTeam(app, organizer.headers, slug, `sec-ok-team-${SUFFIX}`);
    await app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services`,
      headers: organizer.headers,
      payload: { name: 'ok-svc', protocol: 'tcp', internalPort: 9000 },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/ok-svc/attacks`,
      headers: organizer.headers,
      payload: { idempotencyKey: 'sec-f1-ok-1', payload: 'FLAG{good}' },
    });
    expect(res.statusCode).toBe(201);
  });
});

describe('보안 픽스 F2 — training scoping/authz (training.ts)', () => {
  it('eventSlug 필수 — 미지정 시 400', async () => {
    const slug = `sec-f2-req-${SUFFIX}`;
    await createLiveEvent(app, organizer.headers, slug);
    const challengeId = await seedChallenge(slug, 'req');
    await seedTrainingPath(slug, `sec-path-req-${SUFFIX}`, [challengeId]);

    const res = await app.inject({
      method: 'POST',
      url: `/api/training/progress/sec-path-req-${SUFFIX}/advance`,
      headers: organizer.headers,
      // eventSlug 누락
      payload: { challengeId, outcome: 'solve' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('이벤트 스코프 — 다른 이벤트의 문제는 404', async () => {
    const slugA = `sec-f2-a-${SUFFIX}`;
    const slugB = `sec-f2-b-${SUFFIX}`;
    await createLiveEvent(app, organizer.headers, slugA);
    await createLiveEvent(app, organizer.headers, slugB);
    const challengeA = await seedChallenge(slugA, 'a');
    const challengeB = await seedChallenge(slugB, 'b');
    await seedTrainingPath(slugA, `sec-path-a-${SUFFIX}`, [challengeA]);

    // 이벤트 A 컨텍스트에 이벤트 B의 문제 id를 advance → 404 (스코프 쿼리)
    const res = await app.inject({
      method: 'POST',
      url: `/api/training/progress/sec-path-a-${SUFFIX}/advance`,
      headers: organizer.headers,
      payload: { challengeId: challengeB, outcome: 'solve', eventSlug: slugA },
    });
    expect(res.statusCode).toBe(404);
  });

  it('상태 게이트 — draft 이벤트에서는 409', async () => {
    const slug = `sec-f2-draft-${SUFFIX}`;
    // 이벤트 생성(초기 상태) → 문제/경로 시드 → draft로 맞춤
    const create = await app.inject({
      method: 'POST',
      url: '/api/events',
      headers: organizer.headers,
      payload: { slug, name: `Security draft ${slug}`, modes: ['training'] },
    });
    expect(create.statusCode).toBe(201);
    const challengeId = await seedChallenge(slug, 'draft');
    await seedTrainingPath(slug, `sec-path-draft-${SUFFIX}`, [challengeId]);

    // draft 전이 (초기 상태가 이미 draft이면 no-op 200)
    const toDraft = await app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/status`,
      headers: organizer.headers,
      payload: { status: 'draft' },
    });
    expect(toDraft.statusCode).toBe(200);

    const res = await app.inject({
      method: 'POST',
      url: `/api/training/progress/sec-path-draft-${SUFFIX}/advance`,
      headers: organizer.headers,
      payload: { challengeId, outcome: 'solve', eventSlug: slug },
    });
    expect(res.statusCode).toBe(409);
  });

  it('경로 멤버십 — 학습 경로에 없는 문제는 422', async () => {
    const slug = `sec-f2-member-${SUFFIX}`;
    await createLiveEvent(app, organizer.headers, slug);
    const challengeId = await seedChallenge(slug, 'member');
    // 경로에는 다른(임의) 문제만 등록 — 이벤트의 문제는 경로 밖
    await seedTrainingPath(slug, `sec-path-member-${SUFFIX}`, [randomUUID()]);

    const res = await app.inject({
      method: 'POST',
      url: `/api/training/progress/sec-path-member-${SUFFIX}/advance`,
      headers: organizer.headers,
      payload: { challengeId, outcome: 'solve', eventSlug: slug },
    });
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('not part of training path');
  });

  it('사용자당 레이트 리밋 — 초과 429 + Retry-After + 감사', async () => {
    const slug = `sec-f2-rl-${SUFFIX}`;
    // 분당 1회 상한 — 이벤트 설정으로 오버라이드
    await createLiveEvent(app, organizer.headers, slug, {
      training: { rateLimits: { advancesPerMinPerUser: 1 } },
    });
    const challengeId = await seedChallenge(slug, 'rl');
    await seedTrainingPath(slug, `sec-path-rl-${SUFFIX}`, [challengeId]);

    const advance = (outcome: 'attempt' | 'solve') =>
      app.inject({
        method: 'POST',
        url: `/api/training/progress/sec-path-rl-${SUFFIX}/advance`,
        headers: organizer.headers,
        payload: { challengeId, outcome, eventSlug: slug },
      });

    // 첫 진행은 허용
    const first = await advance('attempt');
    expect(first.statusCode).toBe(200);
    // 상한(1/분) 초과 → 429 + Retry-After
    const second = await advance('attempt');
    expect(second.statusCode).toBe(429);
    expect(second.headers['retry-after']).toBeDefined();

    // 초과 시 감사 기록
    const row = await db.query.events.findFirst({ where: eq(events.slug, slug) });
    const logs = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.eventId, row!.id));
    expect(logs.map((l) => l.action)).toContain('training.rate_limited');
  });

  it('스코핑 후 정상 흐름 — 경로는 XP 지급 (후회 없음 검증)', async () => {
    const slug = `sec-f2-happy-${SUFFIX}`;
    await createLiveEvent(app, organizer.headers, slug);
    const challengeId = await seedChallenge(slug, 'happy');
    await seedTrainingPath(slug, `sec-path-happy-${SUFFIX}`, [challengeId]);

    const res = await app.inject({
      method: 'POST',
      url: `/api/training/progress/sec-path-happy-${SUFFIX}/advance`,
      headers: organizer.headers,
      payload: { challengeId, outcome: 'solve', eventSlug: slug },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      row: { status: string; xpAwarded: number };
      xpTotal: number;
    };
    expect(body.row.status).toBe('solved');
    // xpPolicy 미지정 → 문제 점수(FR-T5 감쇠 없음)
    expect(body.row.xpAwarded).toBe(100);
    expect(body.xpTotal).toBe(100);
  });
});

describe('보안 라운드2 R2-F3 — training XP 단정성 (상태 머신 1회 지급, ADR-005)', () => {
  it('동일 outcome 반복 — XP는 전이당 1회만 지급 (재전송/replay 무급)', async () => {
    const slug = `sec-r2f3-xp-${SUFFIX}`;
    await createLiveEvent(app, organizer.headers, slug);
    const challengeId = await seedChallenge(slug, 'xp');
    await seedTrainingPath(slug, `sec-path-xp-${SUFFIX}`, [challengeId]);

    const advance = (outcome: 'attempt' | 'solve' | 'reveal') =>
      app.inject({
        method: 'POST',
        url: `/api/training/progress/sec-path-xp-${SUFFIX}/advance`,
        headers: organizer.headers,
        payload: { challengeId, outcome, eventSlug: slug },
      });

    // attempt 2회 — XP 0 (시도 횟수만 누적)
    const a1 = await advance('attempt');
    expect(a1.statusCode).toBe(200);
    const a1Body = a1.json() as { row: { attempts: number; xpAwarded: number } };
    expect(a1Body.row.attempts).toBe(1);
    expect(a1Body.row.xpAwarded).toBe(0);
    const a2 = await advance('attempt');
    const a2Body = a2.json() as { row: { attempts: number; xpAwarded: number } };
    expect(a2Body.row.attempts).toBe(2);
    expect(a2Body.row.xpAwarded).toBe(0);

    // solve 1st — XP 1회 지급 (xpPolicy 미지정 → 문제 점수 100)
    const s1 = await advance('solve');
    expect(s1.statusCode).toBe(200);
    const s1Body = s1.json() as { row: { status: string; xpAwarded: number } };
    expect(s1Body.row.status).toBe('solved');
    expect(s1Body.row.xpAwarded).toBe(100);

    // solve 재전송 — 상태 유지, XP 추가 지급 없음 (1회 지급 불변식)
    const s2 = await advance('solve');
    expect(s2.statusCode).toBe(200);
    const s2Body = s2.json() as { row: { status: string; xpAwarded: number } };
    expect(s2Body.row.status).toBe('solved');
    expect(s2Body.row.xpAwarded).toBe(100);

    // reveal — after_solve 게이트 통과, XP 1회 지급 (+50 = 점수의 50%)
    const r1 = await advance('reveal');
    expect(r1.statusCode).toBe(200);
    const r1Body = r1.json() as { row: { status: string; xpAwarded: number } };
    expect(r1Body.row.status).toBe('revealed');
    expect(r1Body.row.xpAwarded).toBe(150);

    // reveal 재전송 — 상태 유지, XP 추가 지급 없음
    const r2 = await advance('reveal');
    expect(r2.statusCode).toBe(200);
    const r2Body = r2.json() as { row: { status: string; xpAwarded: number } };
    expect(r2Body.row.status).toBe('revealed');
    expect(r2Body.row.xpAwarded).toBe(150);
  });
});