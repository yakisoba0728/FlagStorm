/**
 * M4 하이브리드 플로우 E2E + 통합 테스트 (T5/T6/T7/T9 — 게이트 증거, 헌장 §5).
 *
 * 커버리지 (docs/04-m4-plan.md §7.3):
 * - T5: 페이즈 API (PUT/GET/transition/snapshots — 검증·권한·멱등 409),
 *       상태 머신 단위 검증, 스케줄러 워커 자동 전이 (가짜 시간 주입).
 * - T6: 규칙 시뮬레이터 (영속화 없음, suppressed 4종 reason, 규칙 생략 시 이벤트 규칙).
 * - T7: 헬스체크 규칙 트리거 배선 (service_check_ok/fail), 페이즈 리더보드
 *       (서비스 메서드 + 라우트 폴백 + WS phaseId 발행), phase_started 규칙 발동.
 * - T9: 하이브리드 대회 전체 흐름 — 멀티 페이즈, 전이, 집계 수식, 불변 스냅샷(FR-H6),
 *       공지 자동 생성(FR-H3), 진출 판정(FR-H5), 최종 리더보드 집계.
 *
 * 인프라: 실제 Postgres/Redis (test/infra.ts) + 실제 LedgerStore.
 * 규칙 평가기는 fake(buildTestApp) — 트리거 발동과 원장 기록(FR-CU3, source='rule')을
 * 관찰한다. 순수 엔진 시맨틱은 test/engines/{rules,hybrid}.test.ts가 담당.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';
import type { InstanceKind, ProviderKind } from '@flagstorm/shared';
import {
  buildTestApp,
  createChallenge,
  createTeam,
  promoteToOrganizer,
  registerUser,
  type TestContext,
  type TestUser,
} from './helpers.js';
import {
  FakeJeopardyEngine,
  FakeLeaderboard,
  FakePublisher,
  createFakeRulesEvaluator,
} from './fakes.js';
import { buildApp, type AppDeps, type AppOptions } from '../src/app.js';
import { createDb } from '../src/db/client.js';
import { LedgerStore } from '../src/ledger/store.js';
import { mapScoringEvent } from '../src/api/mappers.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './infra.js';
import {
  PhaseSchedulerWorker,
  createHealthRuleTriggerHandler,
} from '../src/workers/index.js';
import { HealthCheckWorker } from '../src/workers/healthcheck.js';
import type {
  HealthProbeResult,
  InstanceHandle,
  InstanceSpec,
  RunnerProvider,
} from '../src/providers/types.js';
import {
  foldPhaseScores,
  isValidPhaseTransition,
  performPhaseTransition,
  type PhaseTransitionDeps,
} from '../src/api/phases.js';
import {
  createLeaderboardService,
  publishPhaseLeaderboard,
} from '../src/realtime/leaderboard.js';
import { aggregateLeaderboard } from '../src/engines/hybrid.js';
import { auditLog, events as eventsTableCheck, scoringEvents } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';

const uniq = (prefix: string): string =>
  `${prefix}-${randomUUID().slice(0, 8)}`;

/**
 * phases/rules 라우트가 포함된 테스트 앱 조립 — hills.test.ts 패턴 미러:
 * buildTestApp은 앱이 이미 ready 상태라 이후 register가 불가능(avvio "Root
 * plugin has already booted")하므로, 동일 인프라/더블 조립을 로컬에서 구성하고
 * ready 이전에 신규 라우트를 등록한다.
 */
async function buildPhasesTestApp(
  ruleEvents?: Parameters<typeof createFakeRulesEvaluator>[0],
  ruleNotifications?: Parameters<typeof createFakeRulesEvaluator>[1],
): Promise<TestContext> {
  const db = createDb(TEST_DATABASE_URL);
  const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
  const ledgerStore = new LedgerStore(db);
  const ledger = {
    append: async (drafts: Parameters<LedgerStore['append']>[0]) =>
      (await ledgerStore.append(drafts)).map(mapScoringEvent),
  };
  const jeopardy = new FakeJeopardyEngine();
  const rules = createFakeRulesEvaluator(ruleEvents, ruleNotifications);
  const publisher = new FakePublisher();
  const leaderboard = new FakeLeaderboard();
  const options: AppOptions = {
    sessionSecret: 'test-session-secret-0123456789',
    eventFlagSecret: 'test-event-flag-secret-123456',
    logLevel: 'silent',
  };
  const deps: AppDeps = {
    db,
    redis,
    ledger,
    jeopardyEngine: jeopardy,
    rulesEvaluator: rules,
    publisher,
    leaderboard,
  };
  // M4 라우트(phases/rules)는 프로덕션과 동일하게 buildApp이 등록한다
  const app = buildApp(deps, options);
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
    options,
    close: async () => {
      await app.close();
      redis.disconnect();
      await db.$client.end();
    },
  };
}

/** 테스트용 전이 의존성 바인딩 (프로덕션과 동일 조립) */
function transitionDepsOf(ctx: TestContext): PhaseTransitionDeps {
  return {
    db: ctx.db,
    ledger: ctx.deps.ledger,
    rulesEvaluator: ctx.deps.rulesEvaluator,
    publisher: ctx.deps.publisher,
    leaderboard: ctx.deps.leaderboard,
  };
}

// ─────────────────────────────────────────────
// 순수 단위: 상태 머신 + 페이즈 폴드 (인프라 불필요)
// ─────────────────────────────────────────────

describe('T5 단위: 페이즈 상태 머신 (M4 §3.1)', () => {
  it('유효 전이: start(upcoming/skipped), complete(active), skip(upcoming/active)', () => {
    expect(isValidPhaseTransition('upcoming', 'start')).toBe(true);
    expect(isValidPhaseTransition('skipped', 'start')).toBe(true);
    expect(isValidPhaseTransition('active', 'complete')).toBe(true);
    expect(isValidPhaseTransition('upcoming', 'skip')).toBe(true);
    expect(isValidPhaseTransition('active', 'skip')).toBe(true);
  });

  it('무효 전이: completed/skipped에서 되돌아가지 않는 액션은 409 대상', () => {
    expect(isValidPhaseTransition('completed', 'start')).toBe(false);
    expect(isValidPhaseTransition('completed', 'complete')).toBe(false);
    expect(isValidPhaseTransition('completed', 'skip')).toBe(false);
    expect(isValidPhaseTransition('upcoming', 'complete')).toBe(false);
    expect(isValidPhaseTransition('active', 'start')).toBe(false);
    expect(isValidPhaseTransition('skipped', 'complete')).toBe(false);
    expect(isValidPhaseTransition('skipped', 'skip')).toBe(false);
  });
});

describe('T5 단위: foldPhaseScores (시간 창 폴드 — 순수)', () => {
  const t0 = new Date('2026-12-10T09:00:00Z');
  const t1 = new Date('2026-12-10T10:00:00Z');

  it('팀별 총점/버킷 분해/FB 카운트/최초 달성 시각', () => {
    const folds = foldPhaseScores([
      { teamId: 'a', type: 'FLAG_SOLVED', pointsDelta: 100, createdAt: t1 },
      { teamId: 'a', type: 'FIRST_BLOOD', pointsDelta: 50, createdAt: t1 },
      { teamId: 'a', type: 'RULE_EFFECT', pointsDelta: -20, createdAt: t1 },
      { teamId: 'b', type: 'PHASE_BONUS', pointsDelta: 30, createdAt: t0 },
      { teamId: null, type: 'FLAG_SOLVED', pointsDelta: 999, createdAt: t1 }, // 팀 없음 — 제외
    ]);
    expect(folds).toHaveLength(2);
    const a = folds.find((f) => f.teamId === 'a')!;
    expect(a.total).toBe(130);
    expect(a.breakdown.jeopardy).toBe(150);
    // RULE_EFFECT 음수 → penalty 버킷 (scoringTypeToBucket 매핑)
    expect(a.breakdown.penalty).toBe(-20);
    expect(a.firstBloods).toBe(1);
    expect(a.firstAchievedAt).toEqual(t1);
    const b = folds.find((f) => f.teamId === 'b')!;
    expect(b.total).toBe(30);
    expect(b.breakdown.bonus).toBe(30);
  });

  it('입력 순서와 무관 — 같은 행 집합은 같은 폴드 (리플레이 결정성)', () => {
    const rows = [
      { teamId: 'a', type: 'FLAG_SOLVED' as const, pointsDelta: 100, createdAt: t1 },
      { teamId: 'a', type: 'DECAY_APPLY' as const, pointsDelta: -10, createdAt: t0 },
      { teamId: 'b', type: 'KOTH_HOLD' as const, pointsDelta: 45, createdAt: t1 },
    ];
    const forward = foldPhaseScores(rows);
    const reversed = foldPhaseScores([...rows].reverse());
    expect(reversed).toEqual(forward);
  });
});

// ─────────────────────────────────────────────
// T5: 페이즈 API 통합 (검증/권한/멱등 409/스냅샷)
// ─────────────────────────────────────────────

describe('T5 통합: 페이즈 API', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildPhasesTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('PUT 검증: 빈 배열/잘못된 mode/slug 중복 → 400', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = uniq('api-val');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'API Validation', modes: ['hybrid'] },
    });

    const empty = await ctx.app.inject({
      method: 'PUT',
      url: `/api/events/${slug}/phases`,
      headers: user.headers,
      payload: { phases: [] },
    });
    expect(empty.statusCode).toBe(400);

    const badMode = await ctx.app.inject({
      method: 'PUT',
      url: `/api/events/${slug}/phases`,
      headers: user.headers,
      payload: {
        phases: [{ slug: 'p1', name: 'P1', mode: 'quiz', order: 1 }],
      },
    });
    expect(badMode.statusCode).toBe(400);

    const dupSlug = await ctx.app.inject({
      method: 'PUT',
      url: `/api/events/${slug}/phases`,
      headers: user.headers,
      payload: {
        phases: [
          { slug: 'same', name: 'A', mode: 'jeopardy', order: 1 },
          { slug: 'same', name: 'B', mode: 'koth', order: 2 },
        ],
      },
    });
    expect(dupSlug.statusCode).toBe(400);
  });

  it('PUT→GET→전이 사이클: skip/start/complete + 멱등 409 + 감사 로그', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = uniq('api-flow');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'API Flow', modes: ['hybrid'] },
    });

    // PUT (draft 상태) — 페이즈 목록 교체
    const put = await ctx.app.inject({
      method: 'PUT',
      url: `/api/events/${slug}/phases`,
      headers: user.headers,
      payload: {
        phases: [
          {
            slug: 'qualifier',
            name: '예선',
            mode: 'jeopardy',
            order: 1,
            config: { scoring: { weight: 40 }, qualifier: { advanceTopN: 5 } },
          },
          {
            slug: 'finals',
            name: '본선',
            mode: 'koth',
            order: 2,
            config: { scoring: { weight: 60 }, startBonus: 25 },
          },
        ],
      },
    });
    expect(put.statusCode).toBe(200);
    const putBody = put.json() as { phases: Array<{ slug: string; status: string }> };
    expect(putBody.phases.map((p) => p.slug)).toEqual(['qualifier', 'finals']);
    expect(putBody.phases.every((p) => p.status === 'upcoming')).toBe(true);

    // GET 목록 (공개 읽기 — 인증 헤더 없음)
    const list = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/phases`,
    });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { phases: unknown[] }).phases).toHaveLength(2);

    const listedPhases = (list.json() as { phases: Array<{ id: string; slug: string }> }).phases;
    const qualifierId = listedPhases.find((p) => p.slug === 'qualifier')!.id;

    // skip: upcoming → skipped
    const skip = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${qualifierId}/transition`,
      headers: user.headers,
      payload: { action: 'skip' },
    });
    expect(skip.statusCode).toBe(200);
    expect((skip.json() as { phase: { status: string } }).phase.status).toBe('skipped');

    // start: skipped → active (재개)
    const start = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${qualifierId}/transition`,
      headers: user.headers,
      payload: { action: 'start' },
    });
    expect(start.statusCode).toBe(200);
    const startBody = start.json() as {
      phase: { status: string };
      announcement?: { title: string };
      firedTriggers: string[];
    };
    expect(startBody.phase.status).toBe('active');
    expect(startBody.firedTriggers).toContain('phase_started');
    // FR-H3: 공지 자동 생성
    expect(startBody.announcement?.title).toContain('예선');

    // 중복 전이 409: active에서 start 재호출
    const dup = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${qualifierId}/transition`,
      headers: user.headers,
      payload: { action: 'start' },
    });
    expect(dup.statusCode).toBe(409);

    // complete: active → completed
    const complete = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${qualifierId}/transition`,
      headers: user.headers,
      payload: { action: 'complete' },
    });
    expect(complete.statusCode).toBe(200);
    expect((complete.json() as { phase: { status: string } }).phase.status).toBe('completed');

    // 멱등 409: completed에서 complete/start 재호출
    const dupComplete = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${qualifierId}/transition`,
      headers: user.headers,
      payload: { action: 'complete' },
    });
    expect(dupComplete.statusCode).toBe(409);
    const dupStart = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${qualifierId}/transition`,
      headers: user.headers,
      payload: { action: 'start' },
    });
    expect(dupStart.statusCode).toBe(409);

    // 감사 로그: phase.transition (사용자 액터) — 이 이벤트의 전이 3건 이상
    const eventRow = await ctx.db.query.events.findFirst({
      where: eq(eventsTableCheck.slug, slug),
    });
    const auditRows = await ctx.db.query.auditLog.findMany({
      where: eq(auditLog.action, 'phase.transition'),
    });
    const forEvent = auditRows.filter((row) => row.eventId === eventRow?.id);
    expect(forEvent.length).toBeGreaterThanOrEqual(3);
    expect(
      forEvent.some((row) => (row.actor as { type: string }).type === 'user'),
    ).toBe(true);
  });

  it('권한: 미인증 전이 401, 비작성자 403', async () => {
    const owner = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, owner.id);
    const slug = uniq('api-auth');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: owner.headers,
      payload: { slug, name: 'API Auth', modes: ['hybrid'] },
    });
    const put = await ctx.app.inject({
      method: 'PUT',
      url: `/api/events/${slug}/phases`,
      headers: owner.headers,
      payload: {
        phases: [{ slug: 'p1', name: 'P1', mode: 'jeopardy', order: 1 }],
      },
    });
    const phaseId = (put.json() as { phases: Array<{ id: string }> }).phases[0]!.id;

    // 미인증 → 401
    const anon = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${phaseId}/transition`,
      payload: { action: 'start' },
    });
    expect(anon.statusCode).toBe(401);

    // 이벤트 비작성자 player → 403
    const stranger = await registerUser(ctx.app);
    const forbidden = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${phaseId}/transition`,
      headers: stranger.headers,
      payload: { action: 'start' },
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('PUT 게이트: 라이브 이벤트에서 교체 → 409', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = uniq('api-live');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'API Live', modes: ['hybrid'] },
    });
    for (const status of ['published', 'live']) {
      await ctx.app.inject({
        method: 'PATCH',
        url: `/api/events/${slug}`,
        headers: user.headers,
        payload: { status },
      });
    }
    const put = await ctx.app.inject({
      method: 'PUT',
      url: `/api/events/${slug}/phases`,
      headers: user.headers,
      payload: {
        phases: [{ slug: 'p1', name: 'P1', mode: 'jeopardy', order: 1 }],
      },
    });
    expect(put.statusCode).toBe(409);
  });

  it('스냅샷: 미완료 페이즈는 빈 배열, 미존재 페이즈는 404', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = uniq('api-snap');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'API Snap', modes: ['hybrid'] },
    });
    const put = await ctx.app.inject({
      method: 'PUT',
      url: `/api/events/${slug}/phases`,
      headers: user.headers,
      payload: {
        phases: [{ slug: 'p1', name: 'P1', mode: 'jeopardy', order: 1 }],
      },
    });
    const phaseId = (put.json() as { phases: Array<{ id: string }> }).phases[0]!.id;

    const empty = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/phases/${phaseId}/snapshots`,
    });
    expect(empty.statusCode).toBe(200);
    expect((empty.json() as { snapshots: unknown[] }).snapshots).toEqual([]);

    const notFound = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/phases/${randomUUID()}/snapshots`,
    });
    expect(notFound.statusCode).toBe(404);
  });
});

// ─────────────────────────────────────────────
// T5: 스케줄러 워커 자동 전이 (가짜 시간 주입)
// ─────────────────────────────────────────────

describe('T5 통합: PhaseSchedulerWorker 자동 전이', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await buildPhasesTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('scheduledStartAt 도달 시 자동 start, scheduledEndAt 도달 시 자동 complete (시스템 액터)', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = uniq('sched');
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Scheduler', modes: ['hybrid'] },
    });
    expect(created.statusCode).toBe(201);
    const eventId = created.json<{ id: string }>().id;
    const put = await ctx.app.inject({
      method: 'PUT',
      url: `/api/events/${slug}/phases`,
      headers: user.headers,
      payload: {
        phases: [
          {
            slug: 'main',
            name: 'Main',
            mode: 'jeopardy',
            order: 1,
            scheduledStartAt: '2026-12-10T09:00:00Z',
            scheduledEndAt: '2026-12-10T15:00:00Z',
          },
        ],
      },
    });
    expect(put.statusCode).toBe(200);

    // 가짜 시간: 12:00 — 시작 시각(09:00) 지남, 종료 시각(15:00) 아직
    let fakeNow = new Date('2026-12-10T12:00:00Z');
    const worker = new PhaseSchedulerWorker({
      db: ctx.db,
      performTransition: (eid, pid, action, actor, now) =>
        performPhaseTransition(transitionDepsOf(ctx), eid, pid, action, actor, now),
      now: () => fakeNow,
    });

    const first = await worker.runOnce(eventId);
    expect(first.transitions).toHaveLength(1);
    expect(first.transitions[0]).toMatchObject({ slug: 'main', action: 'start' });
    expect(first.errors).toBe(0);

    // 자동 전이 후 상태 확인
    let list = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/phases`,
    });
    expect(
      (list.json() as { phases: Array<{ status: string }> }).phases[0]!.status,
    ).toBe('active');

    // 가짜 시간 전진: 16:00 — 종료 시각(15:00) 지남 → 자동 complete
    fakeNow = new Date('2026-12-10T16:00:00Z');
    const second = await worker.runOnce(eventId);
    expect(second.transitions).toHaveLength(1);
    expect(second.transitions[0]).toMatchObject({ slug: 'main', action: 'complete' });

    list = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/phases`,
    });
    expect(
      (list.json() as { phases: Array<{ status: string }> }).phases[0]!.status,
    ).toBe('completed');

    // 감사 로그: 시스템 액터 전이 기록
    const auditRows = await ctx.db.query.auditLog.findMany({
      where: eq(auditLog.action, 'phase.transition'),
    });
    const systemActed = auditRows.filter(
      (row) => (row.actor as { type: string }).type === 'system',
    );
    expect(systemActed.length).toBeGreaterThanOrEqual(2);
  });

  it('만기 조회 후 상태가 바뀐 페이즈는 재조회로 건너뜀 (멱등)', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = uniq('sched-idem');
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Scheduler Idempotent', modes: ['hybrid'] },
    });
    const eventId = created.json<{ id: string }>().id;
    const put = await ctx.app.inject({
      method: 'PUT',
      url: `/api/events/${slug}/phases`,
      headers: user.headers,
      payload: {
        phases: [
          {
            slug: 'p1',
            name: 'P1',
            mode: 'koth',
            order: 1,
            scheduledStartAt: '2026-12-10T09:00:00Z',
          },
        ],
      },
    });
    const phaseId = (put.json() as { phases: Array<{ id: string }> }).phases[0]!.id;

    // 수동으로 먼저 active 전이 — 이후 스케줄러 runOnce는 중복 start 없이 통과
    await performPhaseTransition(
      transitionDepsOf(ctx),
      eventId,
      phaseId,
      'start',
      { type: 'user', name: 'tester' },
    );
    const worker = new PhaseSchedulerWorker({
      db: ctx.db,
      performTransition: (eid, pid, action, actor, now) =>
        performPhaseTransition(transitionDepsOf(ctx), eid, pid, action, actor, now),
      now: () => new Date('2026-12-10T12:00:00Z'),
    });
    const result = await worker.runOnce(eventId);
    // 이미 active — scheduledStartAt는 만기 지났지만 페이즈는 upcoming이 아니므로
    // 스윕 대상에서 제외된다 (중복 전이 없음). 완료/시작 모두 재발화하지 않는다.
    expect(result.transitions).toHaveLength(0);
    expect(result.errors).toBe(0);
    const after = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/phases`,
      headers: user.headers,
    });
    const afterPhases = (after.json() as { phases: Array<{ status: string }> }).phases;
    expect(afterPhases[0]!.status).toBe('active'); // 수동 전이 상태 유지
  });
});

// ─────────────────────────────────────────────
// T7: 헬스체크 → 규칙 트리거 배선
// ─────────────────────────────────────────────

/** 스크립트된 헬스 결과 프로바이더 (healthcheck.test.ts 패턴 미러) */
class ScriptedProbeProvider implements RunnerProvider {
  kind: ProviderKind = 'local';
  private readonly results: boolean[];
  private idx = 0;
  constructor(results: boolean[]) {
    this.results = results;
  }
  async listInstances(): Promise<InstanceHandle[]> {
    const now = new Date();
    const spec: InstanceSpec = {
      eventId: 'ev-x',
      teamId: 'team-x',
      kind: 'ad_service' as InstanceKind,
      name: 'svc-1',
    };
    return [{ id: 'inst-1', spec, status: 'running', createdAt: now, lastAccessedAt: now }];
  }
  async healthCheck(): Promise<HealthProbeResult> {
    const ok = this.results[Math.min(this.idx++, this.results.length - 1)]!;
    return ok ? { ok: true, status: 200 } : { ok: false };
  }
  async createInstance(): Promise<InstanceHandle> {
    throw new Error('unused');
  }
  async getInstance(): Promise<InstanceHandle | null> {
    return null;
  }
  async restartInstance(): Promise<InstanceHandle> {
    throw new Error('unused');
  }
  async destroyInstance(): Promise<void> {}
  async touchInstance(): Promise<void> {}
}

describe('T7 통합: 헬스체크 규칙 트리거 (service_check_ok/fail)', () => {
  it('결정적 전환에서만 onRuleTrigger 발화 — up→ok, down→fail', async () => {
    // 가짜 타이머로 구동 — start()의 즉시틱 + H-2 재진입 가드(ticking) 때문에
    // 수동 runOnce는 이전 틱 진행 시 틱이 조용히 스킵될 수 있어 결정적이지
    // 않다. 워커 단위 테스트(workers/healthcheck.test.ts)와 동일한 구동 패턴.
    vi.useFakeTimers();
    try {
      const triggers: Array<{ name: string; state: string; teamId: string | null }> = [];
      const worker = new HealthCheckWorker({
        provider: new ScriptedProbeProvider([
          true, true, true, true, false, false, false, false,
        ]),
      });
      worker.start('ev-x', {
        checkIntervalSec: 1,
        onRuleTrigger: (info) => {
          triggers.push({ name: info.name, state: info.state, teamId: info.teamId });
        },
      });
      // 즉시틱 + 6주기 = 7회 체크 — K-of-N(2-of-3):
      // 체크1 성공 → flaky_up / 체크2 성공 → up(ok 발화) / 체크3-4 성공 → up 유지
      // 체크5 실패 → flaky_down / 체크6 실패 → down(fail 발화) / 체크7 실패 → down 유지
      await vi.advanceTimersByTimeAsync(6000);
      worker.stop();

      expect(triggers.map((t) => t.name)).toEqual([
        'service_check_ok',
        'service_check_fail',
      ]);
      expect(triggers[0]!.state).toBe('up');
      expect(triggers[1]!.state).toBe('down');
      expect(triggers[0]!.teamId).toBe('team-x');
    } finally {
      vi.useRealTimers();
    }
  });

  it('createHealthRuleTriggerHandler: 규칙 평가 → RULE_EFFECT 원장 기록 (FR-CU3)', async () => {
    const ruleKey = `hc-rule-${randomUUID()}`;
    const hcCtx = await buildPhasesTestApp([
      { type: 'RULE_EFFECT', pointsDelta: 75, idempotencyKey: ruleKey },
    ]);
    try {
      const user = await registerUser(hcCtx.app);
      await promoteToOrganizer(hcCtx.db, user.id);
      const slug = uniq('hc-rule');
      const created = await hcCtx.app.inject({
        method: 'POST',
        url: '/api/events',
        headers: user.headers,
        payload: { slug, name: 'HC Rule', modes: ['attack_defense'] },
      });
      const eventId = created.json<{ id: string }>().id;
      // service_check_ok 규칙 (이벤트 저장 스키마 호환 형태)
      const rulesPatch = await hcCtx.app.inject({
        method: 'PATCH',
        url: `/api/events/${slug}`,
        headers: user.headers,
        payload: {
          scoringRules: [
            {
              id: 'healthy-bonus',
              name: 'Healthy bonus',
              enabled: true,
              trigger: 'service_check_ok',
              conditions: [],
              effects: [{ type: 'add_points', points: 75 }],
              version: 1,
            },
          ],
        },
      });
      expect(rulesPatch.statusCode).toBe(200);
      const handler = createHealthRuleTriggerHandler(hcCtx.deps);
      await handler(eventId, {
        name: 'service_check_ok',
        instanceId: 'inst-1',
        instanceName: 'svc-1',
        state: 'up',
        teamId: null,
        health: { ok: true, status: 200 },
        at: new Date('2026-12-10T12:00:00Z'),
      });

      // 규칙 평가기가 service_check_ok 트리거로 호출되었는가
      expect(
        hcCtx.rules.calls.some((c) => c.trigger.trigger === 'service_check_ok'),
      ).toBe(true);
      // 원장에 RULE_EFFECT (source='rule') 기록 — FR-CU3
      const rows = await hcCtx.db
        .select()
        .from(scoringEvents)
        .where(eq(scoringEvents.eventId, eventId));
      const ruleRows = rows.filter((r) => r.source === 'rule');
      expect(ruleRows.length).toBeGreaterThanOrEqual(1);
      expect(ruleRows[0]!.type).toBe('RULE_EFFECT');
      expect(ruleRows[0]!.pointsDelta).toBe(75);

      // 멱등성: 같은 전환 재발화 → 원장 중복 없음 (결정적 uniqueRef)
      await handler(eventId, {
        name: 'service_check_ok',
        instanceId: 'inst-1',
        instanceName: 'svc-1',
        state: 'up',
        teamId: null,
        health: { ok: true, status: 200 },
        at: new Date('2026-12-10T12:00:00Z'),
      });
      const rowsAfter = await hcCtx.db
        .select()
        .from(scoringEvents)
        .where(eq(scoringEvents.eventId, eventId));
      expect(
        rowsAfter.filter((r) => r.source === 'rule').length,
      ).toBe(ruleRows.length);
    } finally {
      await hcCtx.close();
    }
  });
});

// ─────────────────────────────────────────────
// T7: 페이즈 리더보드 (서비스 메서드 + WS phaseId 발행)
// ─────────────────────────────────────────────

describe('T7 통합: 페이즈별 리더보드 + WS phaseId', () => {
  it('getActivePhase/getPhaseLeaderboard — 시간 창 폴드, publishPhaseLeaderboard는 phaseId 전달', async () => {
    const ctx = await buildPhasesTestApp();
    try {
      const user = await registerUser(ctx.app);
      await promoteToOrganizer(ctx.db, user.id);
      const slug = uniq('plb');
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/events',
        headers: user.headers,
        payload: { slug, name: 'Phase LB', modes: ['hybrid'] },
      });
      const eventId = created.json<{ id: string }>().id;
      const put = await ctx.app.inject({
        method: 'PUT',
        url: `/api/events/${slug}/phases`,
        headers: user.headers,
        payload: {
          phases: [
            { slug: 'qualifier', name: 'Q', mode: 'jeopardy', order: 1 },
            { slug: 'finals', name: 'F', mode: 'koth', order: 2 },
          ],
        },
      });
      expect(put.statusCode).toBe(200);
      const phasesOut = (put.json() as { phases: Array<{ id: string; slug: string }> }).phases;

      // 페이즈1 시작 + 원장 이벤트 2건 기록 (제출 없이 직접 append — 폴드 검증)
      await performPhaseTransition(
        transitionDepsOf(ctx),
        eventId,
        phasesOut[0]!.id,
        'start',
        { type: 'user', name: 'tester' },
      );
      await ctx.deps.ledger.append([
        {
          eventId,
          teamId: null,
          type: 'FLAG_SOLVED',
          source: 'native',
          pointsDelta: 120,
          idempotencyKey: `plb-flag-${randomUUID()}`,
          subject: {},
        },
      ]);

      const service = createLeaderboardService(ctx.redis, ctx.db);
      const active = await service.getActivePhase(slug);
      expect(active?.slug).toBe('qualifier');

      const lb = await service.getPhaseLeaderboard(slug, 'qualifier');
      expect(lb.phaseId).toBe(phasesOut[0]!.id);
      expect(lb.phaseSlug).toBe('qualifier');
      // 팀 없는 이벤트 — 폴드는 팀 행만 집계 (빈 항목이 정상)
      expect(Array.isArray(lb.entries)).toBe(true);

      // 미존재 페이즈 — 빈 결과 (phaseId null)
      const missing = await service.getPhaseLeaderboard(slug, 'nope');
      expect(missing.phaseId).toBeNull();
      expect(missing.entries).toEqual([]);

      // publishPhaseLeaderboard — WS 발행에 phaseId 실림 (§5.3)
      const published: Array<{ slug: string; phaseId?: string }> = [];
      const mockPublisher = {
        publishLeaderboard: async (
          eventSlug: string,
          _entries: unknown,
          phaseId?: string,
        ) => {
          published.push({ slug: eventSlug, phaseId });
        },
        publishFeedItem: async () => {},
        publishAnnouncement: async () => {},
        publishInstanceUpdate: async () => {},
      };
      await publishPhaseLeaderboard(service, mockPublisher, slug, 'qualifier');
      expect(published).toHaveLength(1);
      expect(published[0]!.slug).toBe(slug);
      expect(published[0]!.phaseId).toBe(phasesOut[0]!.id);
    } finally {
      await ctx.close();
    }
  });
});

// ─────────────────────────────────────────────
// T6: 규칙 시뮬레이터 (영속화 없음)
// ─────────────────────────────────────────────

describe('T6 통합: POST /rules/simulate', () => {
  let ctx: TestContext;
  let slug: string;
  let simUser: TestUser;
  beforeAll(async () => {
    ctx = await buildPhasesTestApp();
    simUser = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, simUser.id);
    slug = uniq('sim');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: simUser.headers,
      payload: { slug, name: 'Simulator', modes: ['jeopardy'] },
    });
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('확장 DSL 평가: suppressed 4종 reason (cycle/depth_limit/max_activations/max_points_per_hour)', async () => {
    const rules = [
      // A: 조건 통과 → add_points + emit_trigger('manual') 체이닝
      {
        id: 'sim-a',
        name: 'A',
        enabled: true,
        trigger: 'flag_submitted' as const,
        conditions: [{ field: 'points' as const, op: 'gte' as const, value: 500 }],
        effects: [
          { type: 'add_points' as const, points: 250 },
          { type: 'emit_trigger' as const, trigger: 'manual' as const },
        ],
        version: 1,
      },
      // B: manual 트리거 — 체이닝 효과 (add_points + notify)
      {
        id: 'sim-b',
        name: 'B',
        enabled: true,
        trigger: 'manual' as const,
        conditions: [],
        effects: [
          { type: 'add_points' as const, points: 100 },
          { type: 'notify' as const, channel: 'feed' as const, message: 'chained' },
        ],
        version: 1,
      },
      // C: 자기 트리거 재발동 — cycle 억제
      {
        id: 'sim-c',
        name: 'C',
        enabled: true,
        trigger: 'flag_submitted' as const,
        conditions: [],
        effects: [{ type: 'emit_trigger' as const, trigger: 'flag_submitted' as const }],
        version: 1,
      },
      // D: 한계 — maxActivationsPerTrigger 초과 시뮬레이션 (usage 주입)
      {
        id: 'sim-d',
        name: 'D',
        enabled: true,
        trigger: 'flag_submitted' as const,
        conditions: [],
        effects: [{ type: 'add_points' as const, points: 10 }],
        version: 1,
        limits: { maxActivationsPerTrigger: 1 },
      },
      // E: 한계 — maxPointsPerHour 초과 시뮬레이션 (usage 주입)
      {
        id: 'sim-e',
        name: 'E',
        enabled: true,
        trigger: 'flag_submitted' as const,
        conditions: [],
        effects: [{ type: 'add_points' as const, points: 100 }],
        version: 1,
        limits: { maxPointsPerHour: 50 },
      },
      // F1..F4: 깊이 상한 체인 — flag→manual→sco→hill→(깊이 초과)
      {
        id: 'sim-f1',
        name: 'F1',
        enabled: true,
        trigger: 'flag_submitted' as const,
        conditions: [],
        effects: [{ type: 'emit_trigger' as const, trigger: 'manual' as const }],
        version: 1,
      },
      {
        id: 'sim-f2',
        name: 'F2',
        enabled: true,
        trigger: 'manual' as const,
        conditions: [],
        effects: [{ type: 'emit_trigger' as const, trigger: 'service_check_ok' as const }],
        version: 1,
      },
      {
        id: 'sim-f3',
        name: 'F3',
        enabled: true,
        trigger: 'service_check_ok' as const,
        conditions: [],
        effects: [{ type: 'emit_trigger' as const, trigger: 'hill_captured' as const }],
        version: 1,
      },
      {
        id: 'sim-f4',
        name: 'F4',
        enabled: true,
        trigger: 'hill_captured' as const,
        conditions: [],
        effects: [{ type: 'emit_trigger' as const, trigger: 'flag_submitted' as const }],
        version: 1,
      },
    ];

    const before = await ctx.db
      .select({ id: scoringEvents.id })
      .from(scoringEvents);

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/rules/simulate`,
      headers: simUser.headers,
      payload: {
        rules,
        trigger: 'flag_submitted',
        subject: { points: 600, category: 'web', teamId: 'team-1', teamSlug: 'team-1' },
        context: {
          usage: {
            activations: { 'sim-d:flag_submitted:team-1': 1 }, // D는 이미 1회 발동 → 초과
            pointsLastHour: { 'sim-e': 40 }, // 40 + 100 > 50 → 초과
          },
        },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      events: Array<{ type: string; pointsDelta: number; idempotencyKey: string }>;
      notifications: Array<{ channel: string; message: string }>;
      suppressed: Array<{ ruleId: string; reason: string }>;
    };

    // 이벤트: A(250) + B(100, 체이닝) + D(10) + E는 억제 + F 체인은 채점 이벤트 없음
    expect(body.events.some((e) => e.pointsDelta === 250)).toBe(true);
    expect(body.events.some((e) => e.pointsDelta === 100)).toBe(true); // sim-b
    expect(body.events.every((e) => e.type === 'RULE_EFFECT')).toBe(true);
    expect(body.events.every((e) => e.idempotencyKey.startsWith('rule:'))).toBe(true);
    // 알림: B의 notify
    expect(body.notifications.some((n) => n.message === 'chained')).toBe(true);
    // 억제 4종 reason
    const reasons = new Set(body.suppressed.map((s) => s.reason));
    expect(reasons.has('cycle')).toBe(true); // sim-c 자기 재발동
    expect(reasons.has('depth_limit')).toBe(true); // F1..F4 깊이 상한
    expect(reasons.has('max_activations')).toBe(true); // sim-d
    expect(reasons.has('max_points_per_hour')).toBe(true); // sim-e

    // 영속화 없음: 원장 행 변화 0 (FR-CU4 — 시뮬레이터는 순수 평가)
    const after = await ctx.db
      .select({ id: scoringEvents.id })
      .from(scoringEvents);
    expect(after.length).toBe(before.length);
  });

  it('rules 생략 시 이벤트의 현재 규칙 사용 — 200 + 응답 형태', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/rules/simulate`,
      headers: simUser.headers,
      payload: { trigger: 'manual', subject: { category: 'web' } },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { events: unknown[]; notifications: unknown[]; suppressed: unknown[] };
    expect(Array.isArray(body.events)).toBe(true);
    expect(Array.isArray(body.notifications)).toBe(true);
    expect(Array.isArray(body.suppressed)).toBe(true);
  });

  it('미인증 → 401', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/rules/simulate`,
      payload: { trigger: 'manual', subject: {} },
    });
    expect(res.statusCode).toBe(401);
  });
});

// ─────────────────────────────────────────────
// T9: 하이브리드 대회 전체 E2E (게이트 증거 — 헌장 §5)
// ─────────────────────────────────────────────

describe('T9 E2E: 하이브리드 대회 전체 흐름 (FR-H1..H6)', () => {
  let ctx: TestContext;
  let slug: string;
  let eventId: string;
  let organizerHeaders: Record<string, string>;

  beforeAll(async () => {
    // 규칙 평가자 기본 출력: RULE_EFFECT +100 (첫 발동만 원장 기록 — 멱등 키 고정)
    // 멱등 키를 컨텍스트별로 고유하게 — 테스트 간 DB 공유 시 기본 키('fake-rule:0')가
    // 선행 테스트의 원장 행과 충돌해 dedup되는 것을 방지한다.
    ctx = await buildPhasesTestApp([
      {
        type: 'RULE_EFFECT',
        pointsDelta: 100,
        idempotencyKey: `e2e-rule-${randomUUID()}`,
      },
    ]);

    const organizer = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, organizer.id);
    organizerHeaders = organizer.headers;
    slug = uniq('hybrid-e2e');
    const create = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: organizerHeaders,
      payload: {
        slug,
        name: 'Hybrid E2E',
        modes: ['hybrid'],
        config: { hybrid: { aggregateStrategy: 'weighted', autoAdvance: true } },
      },
    });
    expect(create.statusCode).toBe(201);
    eventId = create.json<{ id: string }>().id;
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('전체 흐름: 페이즈 설정 → 시작(규칙/공지) → 제출 → 종료(스냅샷/진출) → 자동 진행 → 최종 집계', async () => {
    const headers = organizerHeaders;

    // ── 1. 페이즈 설정 (draft 상태에서 PUT — 라이브 게이트 통과) ──
    const put = await ctx.app.inject({
      method: 'PUT',
      url: `/api/events/${slug}/phases`,
      headers,
      payload: {
        phases: [
          {
            slug: 'qualifier',
            name: '예선',
            mode: 'jeopardy',
            order: 1,
            config: {
              scoring: { weight: 40 },
              qualifier: { advanceTopN: 1 },
              startBonus: 30,
            },
          },
          {
            slug: 'finals',
            name: '본선',
            mode: 'koth',
            order: 2,
            config: { scoring: { weight: 60 }, startBonus: 25 },
          },
        ],
      },
    });
    expect(put.statusCode).toBe(200);
    const phaseList = (put.json() as { phases: Array<{ id: string; slug: string }> }).phases;
    const qualifierId = phaseList.find((p) => p.slug === 'qualifier')!.id;
    const finalsId = phaseList.find((p) => p.slug === 'finals')!.id;

    // ── 2. 이벤트 live 전이 (draft → published → live) ──
    for (const status of ['published', 'live']) {
      const patch = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/events/${slug}`,
        headers,
        payload: { status },
      });
      expect(patch.statusCode).toBe(200);
    }

    // ── 3. 문제 2개 + 팀 2개 ( 서로 다른 사용자 — 팀 소속 검증) ──
    const chalA = await createChallenge(ctx.app, headers, slug, {
      slug: uniq('chal-a'),
      title: 'Alpha Challenge',
      description: 'For team A',
      category: 'web',
      points: 100,
      config: { flag: { type: 'static', value: `FLAGSTORM{alpha-${slug}}` } },
    });
    const chalB = await createChallenge(ctx.app, headers, slug, {
      slug: uniq('chal-b'),
      title: 'Beta Challenge',
      description: 'For finals',
      category: 'pwn',
      points: 200,
      config: { flag: { type: 'static', value: `FLAGSTORM{beta-${slug}}` } },
    });
    const userA = await registerUser(ctx.app);
    const userB = await registerUser(ctx.app);
    const teamA = await createTeam(ctx.app, userA.headers, slug, 'Team Alpha');
    const teamB = await createTeam(ctx.app, userB.headers, slug, 'Team Beta');

    // ── 4. 규칙 저장 (phase_started → 보너스 + 알림) ──
    const rulesPatch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers,
      payload: {
        scoringRules: [
          {
            id: 'phase-kickoff',
            name: 'Phase kickoff bonus',
            enabled: true,
            trigger: 'phase_started',
            conditions: [],
            effects: [
              { type: 'add_points', points: 100 },
              { type: 'notify', channel: 'feed', message: 'phase started!' },
            ],
            version: 1,
          },
        ],
      },
    });
    expect(rulesPatch.statusCode).toBe(200);

    // ── 5. 페이즈1 시작 — 규칙 발동 + 공지 + PHASE_BONUS (FR-H3, §3.5.5) ──
    ctx.rules.calls.length = 0;
    const start = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${qualifierId}/transition`,
      headers,
      payload: { action: 'start' },
    });
    expect(start.statusCode).toBe(200);
    const startBody = start.json() as {
      phase: { id: string; status: string };
      announcement: { title: string; body: string };
      firedTriggers: string[];
    };
    expect(startBody.phase.status).toBe('active');
    expect(startBody.firedTriggers).toEqual(['phase_started']);
    // 규칙 엔진이 phase_started 트리거로 평가되었는가
    expect(
      ctx.rules.calls.some((c) => c.trigger.trigger === 'phase_started'),
    ).toBe(true);
    // 공지 자동 생성 + 브로드캐스트 (FR-H3)
    expect(startBody.announcement.title).toContain('예선');
    expect(
      ctx.publisher.announcements.some((a) => a.eventSlug === slug),
    ).toBe(true);
    // PHASE_BONUS 원장: 팀당 1회 (멱등 키 결정성)
    const bonusRows = await ctx.db
      .select()
      .from(scoringEvents)
      .where(eq(scoringEvents.eventId, eventId));
    const phaseBonuses = bonusRows.filter((r) => r.type === 'PHASE_BONUS');
    expect(phaseBonuses).toHaveLength(2); // teamA + teamB
    expect(phaseBonuses.every((r) => r.pointsDelta === 30)).toBe(true);
    const ruleRows = bonusRows.filter((r) => r.source === 'rule');
    expect(ruleRows.length).toBeGreaterThanOrEqual(1); // FR-CU3: 규칙 효과 원장 기록
    expect(ruleRows[0]!.type).toBe('RULE_EFFECT');

    // ── 6. 팀 A가 예선 문제 제출 — 점수 반영 ──
    const submitA = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/${(chalA as { slug: string }).slug}/submit`,
      headers: userA.headers,
      payload: {
        idempotencyKey: randomUUID(),
        payload: `FLAGSTORM{alpha-${slug}}`,
      },
    });
    expect(submitA.statusCode).toBeLessThan(300);
    const submitBody = submitA.json() as { submission: { result: string } };
    expect(submitBody.submission.result).toBe('correct');

    // 페이즈 리더보드가 제출 점수를 반영하는가 (라우트 폴백 경로 — FakeLeaderboard)
    const plb = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/phases/${qualifierId}/leaderboard`,
    });
    expect(plb.statusCode).toBe(200);
    const plbBody = plb.json() as {
      phaseId: string;
      phaseSlug: string;
      entries: Array<{ teamId: string; total: number }>;
    };
    expect(plbBody.phaseId).toBe(qualifierId);
    expect(plbBody.phaseSlug).toBe('qualifier');
    const entryA = plbBody.entries.find((e) => e.teamId === teamA.id);
    expect(entryA).toBeDefined();
    // 예선 팀 A: FLAG_SOLVED 100 + PHASE_BONUS 30 = 130
    // (fake 규칙 RULE_EFFECT는 phase_started 발동에 먼저 소진 — 멱등 키 dedup)
    expect(entryA!.total).toBe(130);

    // ── 7. 페이즈1 종료 — 불변 스냅샷 + 진출 판정 + auto-advance (FR-H5/H6) ──
    const complete = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${qualifierId}/transition`,
      headers,
      payload: { action: 'complete' },
    });
    expect(complete.statusCode).toBe(200);
    const completeBody = complete.json() as {
      phase: { status: string };
      advancedPhase?: { id: string; slug: string; status: string };
    };
    expect(completeBody.phase.status).toBe('completed');
    // autoAdvance: 본선이 자동으로 시작되었다
    expect(completeBody.advancedPhase?.slug).toBe('finals');
    expect(completeBody.advancedPhase?.status).toBe('active');

    const snaps = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/phases/${qualifierId}/snapshots`,
    });
    expect(snaps.statusCode).toBe(200);
    const snapBody = snaps.json() as {
      snapshots: Array<{
        teamId: string;
        total: number;
        rank: number;
        advanced: boolean;
        phaseMax: number;
        takenAt: string;
      }>;
    };
    expect(snapBody.snapshots).toHaveLength(2);
    const snapA = snapBody.snapshots.find((s) => s.teamId === teamA.id)!;
    const snapB = snapBody.snapshots.find((s) => s.teamId === teamB.id)!;
    // 순위: 팀 A(130) > 팀 B(30)
    expect(snapA.rank).toBe(1);
    expect(snapB.rank).toBe(2);
    // 진출 판정: advanceTopN=1 → 팀 A만 진출
    expect(snapA.advanced).toBe(true);
    expect(snapB.advanced).toBe(false);
    // 정규화 기준: 관측 최대 = 팀 A 점수
    expect(snapA.phaseMax).toBe(130);
    expect(snapA.total).toBe(130);
    expect(snapB.total).toBe(30);
    expect(snapA.takenAt).toBeTruthy();

    // ── 8. FR-H6: 페이즈 종료 후 규칙 변경 → 스냅샷 불변 ──
    const rulesChange = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers,
      payload: {
        scoringRules: [
          {
            id: 'phase-kickoff-v2',
            name: 'Changed after phase end',
            enabled: true,
            trigger: 'flag_submitted',
            conditions: [],
            effects: [{ type: 'add_points', points: 999 }],
            version: 2,
          },
        ],
      },
    });
    expect(rulesChange.statusCode).toBe(200);
    const snapsAfter = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/phases/${qualifierId}/snapshots`,
    });
    expect(snapsAfter.json()).toEqual(snaps.json()); // 소급 영향 없음

    // ── 9. 페이즈2(본선) 제출 + 수동 종료 ──
    const submitB = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/${(chalB as { slug: string }).slug}/submit`,
      headers: userA.headers,
      payload: {
        idempotencyKey: randomUUID(),
        payload: `FLAGSTORM{beta-${slug}}`,
      },
    });
    expect(submitB.statusCode).toBeLessThan(300);

    const completeFinals = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/phases/${finalsId}/transition`,
      headers,
      payload: { action: 'complete' },
    });
    expect(completeFinals.statusCode).toBe(200);
    const finalsSnaps = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/phases/${finalsId}/snapshots`,
    });
    const finalsBody = finalsSnaps.json() as {
      snapshots: Array<{ teamId: string; total: number; rank: number }>;
    };
    // 본선 팀 A: FLAG_SOLVED 200 + PHASE_BONUS 25 = 225 (fake 규칙은 dedup)
    // 본선 팀 B: PHASE_BONUS 25
    const finalsA = finalsBody.snapshots.find((s) => s.teamId === teamA.id)!;
    const finalsB = finalsBody.snapshots.find((s) => s.teamId === teamB.id)!;
    expect(finalsA.total).toBe(225);
    expect(finalsB.total).toBe(25);
    expect(finalsA.rank).toBe(1);

    // ── 10. 최종 통합 리더보드 = 집계 수식 검증 (FR-H2: weighted 40/60) ──
    const ranked = aggregateLeaderboard(
      [
        {
          teamId: teamA.id,
          phases: [
            { phaseKey: 'qualifier', total: snapA.total, weight: 40 },
            { phaseKey: 'finals', total: finalsA.total, weight: 60 },
          ],
        },
        {
          teamId: teamB.id,
          phases: [
            { phaseKey: 'qualifier', total: snapB.total, weight: 40 },
            { phaseKey: 'finals', total: finalsB.total, weight: 60 },
          ],
        },
      ],
      'weighted',
    );
    // 최종 = floor((130×40 + 225×60)/100) = 187 (팀 A), floor((30×40+25×60)/100) = 27 (팀 B)
    const rankedA = ranked.find((r) => r.teamId === teamA.id)!;
    const rankedB = ranked.find((r) => r.teamId === teamB.id)!;
    expect(rankedA.total).toBe(Math.floor((130 * 40 + 225 * 60) / 100));
    expect(rankedA.total).toBe(187);
    expect(rankedB.total).toBe(Math.floor((30 * 40 + 25 * 60) / 100));
    expect(rankedA.rank).toBe(1);
    expect(rankedB.rank).toBe(2);
  });
});