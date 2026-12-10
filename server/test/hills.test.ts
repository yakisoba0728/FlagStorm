/**
 * KoTH 언덕 API 통합 테스트 — CRUD + 캡처 + 홀딩 점수 + 토큰 바인딩.
 *
 * 실제 Postgres/Redis + Fake 엔진 조립 (helpers.buildTestApp). hills 라우트는
 * buildApp이 /api prefix로 등록하므로 테스트에서는 별도 등록이 필요 없다
 * (중복 등록은 FST_ERR_DUPLICATED_ROUTE를 일으키므로 피한다).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { Redis } from 'ioredis';
import type { Event, Hill } from '@flagstorm/shared';
import {
  buildApp,
  type AppDeps,
  type AppOptions,
  type LedgerStoreLike,
} from '../src/app.js';
import {
  accrueKothCaptureTokens,
  accrueKothHoldPoints,
  accrueKothTick,
  autoReleaseKothHills,
  type CaptureHillResponse,
  type HillWithState,
} from '../src/api/hills.js';
import { createDb } from '../src/db/client.js';
import { auditLog, hillStates, hills, services } from '../src/db/schema.js';
import { LedgerStore } from '../src/ledger/store.js';
import { mapScoringEvent } from '../src/api/mappers.js';
import {
  createChallenge,
  createLiveEvent,
  createTeam,
  promoteToOrganizer,
  registerUser,
  type TestContext,
} from './helpers.js';
import {
  FakeJeopardyEngine,
  FakeLeaderboard,
  FakePublisher,
  createFakeRulesEvaluator,
  type FakeRuleEvent,
  type FakeRuleNotification,
} from './fakes.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './infra.js';

/**
 * hills 라우트가 포함된 테스트 앱 조립 — helpers.buildTestApp과 동일한
 * 인프라/더블 조립을 로컬에서 구성한다 (hillsRoutes는 buildApp이 등록 —
 * 로컬 빌더를 쓰는 이유는 커스텀 deps/options 조립).
 * ruleOpts: 규칙 트리거 테스트용 — fake 평가기가 반환할 이벤트/알림.
 */
async function buildHillsTestApp(
  ruleOpts: {
    ruleEvents?: FakeRuleEvent[];
    ruleNotifications?: FakeRuleNotification[];
  } = {},
): Promise<TestContext> {
  const db = createDb(TEST_DATABASE_URL);
  const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
  const ledgerStore = new LedgerStore(db);
  const ledger: LedgerStoreLike = {
    append: async (drafts) => (await ledgerStore.append(drafts)).map(mapScoringEvent),
  };
  const jeopardy = new FakeJeopardyEngine();
  const rules = createFakeRulesEvaluator(
    ruleOpts.ruleEvents,
    ruleOpts.ruleNotifications,
  );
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
  // hillsRoutes는 buildApp이 /api prefix로 등록한다 (중복 등록 금지)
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

/**
 * 60초 에폭 경계에 정렬한 현재 시각 — 홀딩 정산 결정성용.
 * computeHoldPointsEvents는 크레딧 종료를 60초 창 경계로 정렬한다
 * (endAligned). 정렬되지 않은 now를 주입하면 부분 창이 잘려 기댓값이
 * 실행 시점에 따라 흔들리므로, 홀딩 점수 기댓값을 가진 테스트는 이 헬퍼로
 * 기준 시각을 고정한다 (서버 프로덕션 틱도 에폭 정렬 — index.ts 참조).
 */
function alignedNow(): Date {
  return new Date(Math.floor(Date.now() / 60_000) * 60_000);
}

describe('KoTH 언덕 API', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildHillsTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  /** 라이브 이벤트 + 등록 사용자 — 캡처 테스트의 공통 조립 */
  async function freshEvent(prefix = 'koth'): Promise<{
    event: Event;
    slug: string;
    headers: Record<string, string>;
  }> {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = `${prefix}-${randomUUID().slice(0, 8)}`;
    const event = await createLiveEvent(ctx.app, user.headers, slug, {
      koth: { holdRatePerSec: 1 },
    });
    return { event, slug, headers: user.headers };
  }

  async function createHill(
    slug: string,
    headers: Record<string, string>,
    payload: Record<string, unknown>,
  ): Promise<Hill> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/hills`,
      headers,
      payload,
    });
    if (res.statusCode !== 201) {
      throw new Error(`create hill failed: ${res.statusCode} ${res.body}`);
    }
    return res.json() as Hill;
  }

  async function captureHill(
    slug: string,
    hillId: string,
    headers: Record<string, string>,
    payload: Record<string, unknown> = {},
  ) {
    return ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/hills/${hillId}/capture`,
      headers,
      payload,
    });
  }

  // ─────────────────────────────────────────────
  // CRUD
  // ─────────────────────────────────────────────

  it('언덕 생성 — 명시 값 저장 + 이벤트 기본값 채움 + 상태 행 초기화', async () => {
    const { slug, headers } = await freshEvent('kothcreate');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'flag-hill-challenge',
      title: 'Flag Hill',
      description: 'd',
      category: 'koth',
      points: 10,
    });

    const hill = await createHill(slug, headers, {
      name: 'Summit Hill',
      description: 'The main hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
      holdRatePerSec: 3,
      maxOwners: 2,
      config: { tokenEnabled: true, ttlSec: 120, bonus: 40 },
    });
    expect(hill.name).toBe('Summit Hill');
    expect(hill.status).toBe('active');
    expect(hill.holdRatePerSec).toBe(3);
    expect(hill.maxOwners).toBe(2);
    expect(hill.config).toMatchObject({ tokenEnabled: true, ttlSec: 120, bonus: 40 });

    // 목록 — hill_states 행이 생성 시 초기화된다 (소유자 없음, 캡처 0회)
    const list = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/hills`,
      headers,
    });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { hills: HillWithState[] };
    expect(body.hills).toHaveLength(1);
    expect(body.hills[0].state).toMatchObject({
      ownerTeamId: null,
      heldSince: null,
      capturedCount: 0,
    });
    expect(body.hills[0].ownerTeam).toBeNull();
  });

  it('언덕 생성 — config 미지정 시 이벤트 koth 기본값으로 채움', async () => {
    const { slug, headers } = await freshEvent('kothdefaults');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
    });
    const hill = await createHill(slug, headers, {
      name: 'Default Hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });
    expect(hill.holdRatePerSec).toBe(1); // 이벤트 config.koth.holdRatePerSec
    expect(hill.maxOwners).toBe(1);
    // DEFAULT_EVENT_CONFIG.koth.captureToken과 정합
    expect(hill.config).toMatchObject({ tokenEnabled: false, ttlSec: 300, bonus: 50 });
  });

  it('언덕 생성 — 검증 실패 (이름 누락/조건 타입 오류 → 400, 중복 이름 → 409)', async () => {
    const { slug, headers } = await freshEvent('kothvalidate');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
    });
    const condition = { type: 'flag_submit', challengeId: challenge.id };

    const missingName = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/hills`,
      headers,
      payload: { captureCondition: condition },
    });
    expect(missingName.statusCode).toBe(400);

    const badCondition = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/hills`,
      headers,
      payload: { name: 'X', captureCondition: { type: 'vibes' } },
    });
    expect(badCondition.statusCode).toBe(400);

    await createHill(slug, headers, { name: 'Dup', captureCondition: condition });
    const dup = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/hills`,
      headers,
      payload: { name: 'Dup', captureCondition: condition },
    });
    expect(dup.statusCode).toBe(409);
  });

  it('PATCH — holdRatePerSec 갱신 + config deep-merge (미지정 필드 보존)', async () => {
    const { slug, headers } = await freshEvent('kothpatch');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
    });
    const hill = await createHill(slug, headers, {
      name: 'Patch Hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
      config: { tokenEnabled: true, ttlSec: 120, bonus: 40 },
    });

    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/hills/${hill.id}`,
      headers,
      payload: { holdRatePerSec: 7, config: { bonus: 90 } },
    });
    expect(res.statusCode).toBe(200);
    const updated = res.json() as Hill;
    expect(updated.holdRatePerSec).toBe(7);
    // deep-merge: 지정하지 않은 필드는 기존 값 보존
    expect(updated.config).toMatchObject({ tokenEnabled: true, ttlSec: 120, bonus: 90 });
  });

  it('GET 상세 — 없는 언덕은 404', async () => {
    const { slug, headers } = await freshEvent('koth404');
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/hills/${randomUUID()}`,
      headers,
    });
    expect(res.statusCode).toBe(404);
  });

  it('DELETE — 언덕 은퇴(status retired) + 이후 캡처는 409', async () => {
    const { slug, headers } = await freshEvent('kothretire');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
    });
    const hill = await createHill(slug, headers, {
      name: 'Retire Hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });

    const del = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/events/${slug}/hills/${hill.id}`,
      headers,
    });
    expect(del.statusCode).toBe(204);

    const detail = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/hills/${hill.id}`,
      headers,
    });
    expect((detail.json() as HillWithState).status).toBe('retired');

    const cap = await captureHill(slug, hill.id, headers);
    expect(cap.statusCode).toBe(409);
  });

  // ─────────────────────────────────────────────
  // 캡처 — flag_submit
  // ─────────────────────────────────────────────

  it('캡처(flag_submit) — 오답 미캡처, 정답 캡처 + 소유권 이전, 재캡처 409', async () => {
    const { slug, headers } = await freshEvent('kothflag');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'flag-hill',
      title: 'F',
      description: 'd',
      category: 'koth',
      points: 10,
      config: { flag: { type: 'static', value: 'FLAGSTORM{koth-capture}' } },
    });
    const team = await createTeam(ctx.app, headers, slug, 'Alpha');
    const hill = await createHill(slug, headers, {
      name: 'Flag Hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });

    // 오답 → captured false (엔진 근거 reason)
    const wrong = (await captureHill(slug, hill.id, headers, { flag: 'WRONG' }))
      .json() as CaptureHillResponse;
    expect(wrong.captured).toBe(false);
    expect(wrong.reason).toBe('flag_incorrect');

    // 정답 → captured true + 소유권/team + heldSince + capturedCount
    const ok = (
      await captureHill(slug, hill.id, headers, { flag: 'FLAGSTORM{koth-capture}' })
    ).json() as CaptureHillResponse;
    expect(ok.captured).toBe(true);
    expect(ok.reason).toBe('flag_submitted_correct');
    expect(ok.state.ownerTeamId).toBe(team.id);
    expect(ok.state.capturedCount).toBe(1);
    expect(ok.state.heldSince).not.toBeNull();

    // 같은 팀 재캡처 → 409 (점수 그라인딩 방지)
    const again = await captureHill(slug, hill.id, headers, {
      flag: 'FLAGSTORM{koth-capture}',
    });
    expect(again.statusCode).toBe(409);
  });

  it('캡처(flag_submit) — 소유권 이전 시 이전 홀더 홀딩 점수 정산 (KOTH_HOLD)', async () => {
    const { slug, headers } = await freshEvent('kothhold');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
      config: { flag: { type: 'static', value: 'FLAGSTORM{koth-hold}' } },
    });
    const team1 = await createTeam(ctx.app, headers, slug, 'First');
    const user2 = await registerUser(ctx.app);
    const team2 = await createTeam(ctx.app, user2.headers, slug, 'Second');
    const hill = await createHill(slug, headers, {
      name: 'Hold Hill',
      holdRatePerSec: 1,
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });

    // 팀1 캡처
    await captureHill(slug, hill.id, headers, { flag: 'FLAGSTORM{koth-hold}' });

    // 홀딩 시작을 130.5초 전으로 백데이트 (결정적 정수초 130).
    // 기준 시각을 에폭 정렬 — endAligned 절단으로 기댓값이 흔들리는 것을 방지.
    const ref = alignedNow();
    await ctx.db
      .update(hillStates)
      .set({ heldSince: new Date(ref.getTime() - 130_500) })
      .where(eq(hillStates.hillId, hill.id));

    // 팀2 캡처 → 이전 홀더(팀1)의 KOTH_HOLD 정산
    const transfer = (
      await captureHill(slug, hill.id, user2.headers, { flag: 'FLAGSTORM{koth-hold}' })
    ).json() as CaptureHillResponse;
    expect(transfer.captured).toBe(true);
    expect(transfer.state.ownerTeamId).toBe(team2.id);
    expect(transfer.state.capturedCount).toBe(2);

    const holdEvents = transfer.scoringEvents.filter((e) => e.type === 'KOTH_HOLD');
    expect(holdEvents.length).toBeGreaterThan(0);
    expect(holdEvents.every((e) => e.teamId === team1.id)).toBe(true);
    // 요율 1 × 130 정수초 (마지막 창이 서브초 흡수 — 노 드리프트)
    expect(holdEvents.reduce((sum, e) => sum + e.pointsDelta, 0)).toBe(130);

    // 리더보드 반영 확인 (FakeLeaderboard.applied)
    expect(
      ctx.leaderboard.applied.some(
        (a) => a.type === 'KOTH_HOLD' && a.teamId === team1.id,
      ),
    ).toBe(true);
  });

  // ─────────────────────────────────────────────
  // 캡처 — service_healthy
  // ─────────────────────────────────────────────

  it('캡처(service_healthy) — 체크 실패 미캡처, 성공 시 서비스 팀 소유', async () => {
    const { event, slug, headers } = await freshEvent('kothsvc');
    const team = await createTeam(ctx.app, headers, slug, 'Svc Team');
    // services API 라우트가 없으므로 행을 직접 삽입한다 (테스트 인프라)
    const [service] = await ctx.db
      .insert(services)
      .values({
        eventId: event.id,
        teamId: team.id,
        name: 'koth-service',
        protocol: 'http',
        internalPort: 8080,
        healthcheck: { type: 'http', path: '/' },
        status: 'running',
        lastCheckOk: false,
      })
      .returning();

    const hill = await createHill(slug, headers, {
      name: 'Service Hill',
      captureCondition: { type: 'service_healthy', serviceId: service.id },
    });

    // 마지막 체크 실패 → 미캡처
    const fail = (await captureHill(slug, hill.id, headers)).json() as CaptureHillResponse;
    expect(fail.captured).toBe(false);
    expect(fail.reason).toBe('service_check_failed');

    // 체크 성공으로 갱신 → 캡처 (소유권 = 서비스 팀)
    await ctx.db
      .update(services)
      .set({ lastCheckOk: true })
      .where(eq(services.id, service.id));
    const ok = (await captureHill(slug, hill.id, headers)).json() as CaptureHillResponse;
    expect(ok.captured).toBe(true);
    expect(ok.reason).toBe('service_healthy_single_check');
    expect(ok.state.ownerTeamId).toBe(team.id);
    expect(ok.state.capturedCount).toBe(1);
  });

  // ─────────────────────────────────────────────
  // 캡처 토큰 (FR-K3/K7)
  // ─────────────────────────────────────────────

  it('캡처 토큰 — 발급/바인딩 + 만료 후 KOTH_CAPTURE_BONUS (멱등)', async () => {
    const { event, slug, headers } = await freshEvent('kothtoken');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
      config: { flag: { type: 'static', value: 'FLAGSTORM{koth-token}' } },
    });
    const team = await createTeam(ctx.app, headers, slug, 'Token Team');
    const hill = await createHill(slug, headers, {
      name: 'Token Hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
      config: { tokenEnabled: true, ttlSec: 60, bonus: 42 },
    });

    const res = (
      await captureHill(slug, hill.id, headers, { flag: 'FLAGSTORM{koth-token}' })
    ).json() as CaptureHillResponse;
    expect(res.captured).toBe(true);
    expect(res.token).toBeDefined();
    const token = res.token!;
    expect(token.teamId).toBe(team.id); // 발급 팀에 바인딩 (FR-K7)
    expect(token.bonus).toBe(42);
    expect(
      new Date(token.expiresAt).getTime() - new Date(token.issuedAt).getTime(),
    ).toBe(60_000);

    // 토큰이 hill.config.tokens(예약 키)에 저장된다
    const detail = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/events/${slug}/hills/${hill.id}`,
        headers,
      })
    ).json() as HillWithState;
    const stored = (detail.config.tokens as Array<{ id: string }>) ?? [];
    expect(stored.map((t) => t.id)).toContain(token.id);

    // 만료 시각 이후 → KOTH_CAPTURE_BONUS (키 koth_tok:{tokenId})
    const expiredNow = new Date(new Date(token.issuedAt).getTime() + 61_000);
    const first = await accrueKothCaptureTokens(ctx.deps, event.id, expiredNow);
    const bonus = first.find((e) => e.type === 'KOTH_CAPTURE_BONUS');
    expect(bonus).toBeDefined();
    expect(bonus!.pointsDelta).toBe(42);
    expect(bonus!.idempotencyKey).toBe(`koth_tok:${token.id}`);
    expect(bonus!.teamId).toBe(team.id);

    // 재실행 — 같은 키 dedup (원장 불변, 중복 크레딧 없음)
    const second = await accrueKothCaptureTokens(ctx.deps, event.id, expiredNow);
    expect(second.map((e) => e.id).sort()).toEqual(first.map((e) => e.id).sort());

    // 리더보드 반영 확인
    expect(
      ctx.leaderboard.applied.some(
        (a) => a.type === 'KOTH_CAPTURE_BONUS' && a.pointsDelta === 42,
      ),
    ).toBe(true);
  });

  // ─────────────────────────────────────────────
  // 워커 헬퍼 — 홀딩 점수 누적 틱
  // ─────────────────────────────────────────────

  it('accrueKothHoldPoints — 홀더 언덕 홀딩 크레딧 + 멱등 재실행', async () => {
    const { event, slug, headers } = await freshEvent('kothaccrue');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
      config: { flag: { type: 'static', value: 'FLAGSTORM{koth-accrue}' } },
    });
    const team = await createTeam(ctx.app, headers, slug, 'Holder');
    const hill = await createHill(slug, headers, {
      name: 'Accrue Hill',
      holdRatePerSec: 5,
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });
    await captureHill(slug, hill.id, headers, { flag: 'FLAGSTORM{koth-accrue}' });

    // 홀딩 시작 백데이트 → 결정적 130 정수초 (에폭 정렬 now — endAligned 절단과 일치)
    const now = alignedNow();
    await ctx.db
      .update(hillStates)
      .set({ heldSince: new Date(now.getTime() - 130_500) })
      .where(eq(hillStates.hillId, hill.id));

    const evs = await accrueKothHoldPoints(ctx.deps, event.id, now);
    expect(evs.length).toBeGreaterThan(0);
    expect(evs.every((e) => e.type === 'KOTH_HOLD')).toBe(true);
    // 요율 5 × 130 정수초 = 650 (노 드리프트 — 총합 불변식)
    expect(evs.reduce((sum, e) => sum + e.pointsDelta, 0)).toBe(650);

    // 같은 now 재실행 → 결정적 키 dedup (중복 크레딧 없음)
    const again = await accrueKothHoldPoints(ctx.deps, event.id, now);
    expect(again.map((e) => e.id).sort()).toEqual(evs.map((e) => e.id).sort());
  });

  // ─────────────────────────────────────────────
  // 인증 게이트
  // ─────────────────────────────────────────────

  it('캡처 인증 — 미인증 401, 이벤트 팀 없는 사용자 403', async () => {
    const { slug, headers } = await freshEvent('kothauth');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
    });
    const hill = await createHill(slug, headers, {
      name: 'Auth Hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });

    // 미인증 → 401
    const anon = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/hills/${hill.id}/capture`,
      payload: { flag: 'X' },
    });
    expect(anon.statusCode).toBe(401);

    // 이벤트에 팀이 없는 사용자 → 403
    const loner = await registerUser(ctx.app);
    const noTeam = await captureHill(slug, hill.id, loner.headers);
    expect(noTeam.statusCode).toBe(403);
  });

  it('캡처 게이트 — 이벤트가 live/published 아니면 409', async () => {
    // 초안(draft) 이벤트 — 언덕 생성 + 캡처 시도 (게이트 409 검증)
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = `kothdraft-${randomUUID().slice(0, 8)}`;
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Draft Event', modes: ['koth'] },
    });
    // M1 gap 이후 생성 기본값은 published — draft 게이트 검증을 위해 명시적 전이
    const toDraft = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: user.headers,
      payload: { status: 'draft' },
    });
    expect(toDraft.statusCode).toBe(200);
    const challenge = await createChallenge(ctx.app, user.headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
    });
    const hill = await createHill(slug, user.headers, {
      name: 'Draft Hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });
    const res = await captureHill(slug, hill.id, user.headers, { flag: 'X' });
    expect(res.statusCode).toBe(409);
  });

  // ─────────────────────────────────────────────
  // M1/M4/Finding 5,8,9,11,12,13 수정 검증 — 빈 PATCH/paused/토큰 소유권/
  // 로테이션/자동 해제/종료 게이트
  // ─────────────────────────────────────────────

  it('PATCH — 빈 패치 no-op (200, 현재 언덕 반환; invalid SQL 500 방지)', async () => {
    const { slug, headers } = await freshEvent('kothempty');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
    });
    const hill = await createHill(slug, headers, {
      name: 'Empty Patch Hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/hills/${hill.id}`,
      headers,
      payload: {},
    });
    // services.ts와 동일 no-op 가드 — 빈 SET의 invalid SQL(500)이 아님
    expect(res.statusCode).toBe(200);
    const body = res.json() as Hill;
    expect(body.id).toBe(hill.id);
    expect(body.status).toBe('active');
  });

  it('PATCH status — paused: 홀딩 크레딧 제외 + 캡처 409', async () => {
    const { event, slug, headers } = await freshEvent('kothpaused');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
      config: { flag: { type: 'static', value: 'FLAGSTORM{koth-paused}' } },
    });
    await createTeam(ctx.app, headers, slug, 'Paused Team');
    const hill = await createHill(slug, headers, {
      name: 'Paused Hill',
      holdRatePerSec: 3,
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });
    const cap = (
      await captureHill(slug, hill.id, headers, {
        flag: 'FLAGSTORM{koth-paused}',
      })
    ).json() as CaptureHillResponse;
    expect(cap.captured).toBe(true);

    // 홀딩 백데이트 → active 상태에서 크레딧 발생
    const now = new Date();
    await ctx.db
      .update(hillStates)
      .set({ heldSince: new Date(now.getTime() - 130_000) })
      .where(eq(hillStates.hillId, hill.id));
    const before = await accrueKothHoldPoints(ctx.deps, event.id, now);
    expect(before.length).toBeGreaterThan(0);

    // paused 전이
    const patch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/hills/${hill.id}`,
      headers,
      payload: { status: 'paused' },
    });
    expect(patch.statusCode).toBe(200);
    expect((patch.json() as Hill).status).toBe('paused');

    // 다른 팀 캡처 시도 → 409 (언덕 비활성 게이트)
    const user2 = await registerUser(ctx.app);
    await createTeam(ctx.app, user2.headers, slug, 'Paused Team 2');
    const cap2 = await captureHill(slug, hill.id, user2.headers, {
      flag: 'FLAGSTORM{koth-paused}',
    });
    expect(cap2.statusCode).toBe(409);

    // 홀딩 크레딧 중단 (paused 언덕은 accrue 대상 아님)
    const after = await accrueKothHoldPoints(
      ctx.deps,
      event.id,
      new Date(now.getTime() + 60_000),
    );
    expect(after).toHaveLength(0);
  });

  it('캡처 토큰 보너스 — TTL 내 소유 유지 시만 지급 (FR-K3/M-1)', async () => {
    const { event, slug, headers } = await freshEvent('kothown');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
      config: { flag: { type: 'static', value: 'FLAGSTORM{koth-own}' } },
    });
    const teamA = await createTeam(ctx.app, headers, slug, 'Own Team A');
    const hill = await createHill(slug, headers, {
      name: 'Ownership Hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
      config: { tokenEnabled: true, ttlSec: 60, bonus: 30 },
    });
    const capA = (
      await captureHill(slug, hill.id, headers, {
        flag: 'FLAGSTORM{koth-own}',
      })
    ).json() as CaptureHillResponse;
    expect(capA.captured).toBe(true);
    expect(capA.token?.teamId).toBe(teamA.id);

    // Team B가 언덕 탈취 — Team A는 토큰 보유 중 소유권 상실
    const userB = await registerUser(ctx.app);
    await createTeam(ctx.app, userB.headers, slug, 'Own Team B');
    const capB = (
      await captureHill(slug, hill.id, userB.headers, {
        flag: 'FLAGSTORM{koth-own}',
      })
    ).json() as CaptureHillResponse;
    expect(capB.captured).toBe(true);
    expect(capB.state.ownerTeamId).not.toBe(teamA.id);

    // 만료 시각을 결정적으로 고정 — 소유권 검증이 테스트 대상이므로
    // 실시간 만료 경합( issuance 간격)을 제거한다
    const fixedNow = new Date(Date.now() + 61_000);
    await ctx.db
      .update(hills)
      .set({
        config: {
          ...(hill.config as Record<string, unknown>),
          tokens: [
            { ...capA.token!, expiresAt: fixedNow.toISOString() },
            { ...capB.token!, expiresAt: fixedNow.toISOString() },
          ],
        },
      })
      .where(eq(hills.id, hill.id));

    // 평가 1 — B 소유: B의 토큰(만료)만 보너스, A의 토큰은 미소유 → 없음
    const evsA = await accrueKothCaptureTokens(ctx.deps, event.id, fixedNow);
    const bonusesA = evsA.filter((e) => e.type === 'KOTH_CAPTURE_BONUS');
    expect(bonusesA).toHaveLength(1);
    expect(bonusesA[0].teamId).toBe(capB.state.ownerTeamId);
    expect(bonusesA[0].teamId).not.toBe(teamA.id);
    expect(bonusesA[0].idempotencyKey).toBe(`koth_tok:${capB.token!.id}`);

    // Team A 재캡처 (소유 회복) → A의 만료 토큰에 보너스 지급
    const capA2 = (
      await captureHill(slug, hill.id, headers, {
        flag: 'FLAGSTORM{koth-own}',
      })
    ).json() as CaptureHillResponse;
    expect(capA2.captured).toBe(true);
    const evsA2 = await accrueKothCaptureTokens(ctx.deps, event.id, fixedNow);
    const bonusesA2 = evsA2.filter((e) => e.type === 'KOTH_CAPTURE_BONUS');
    // A의 첫 토큰(만료 + 소유 회복)이 보너스된다 — B의 토큰은 미소유/dedup
    expect(bonusesA2.length).toBeGreaterThanOrEqual(1);
    expect(bonusesA2.every((b) => b.teamId === teamA.id)).toBe(true);
    expect(
      bonusesA2.some((b) => b.idempotencyKey === `koth_tok:${capA.token!.id}`),
    ).toBe(true);
    expect(bonusesA2.every((b) => b.pointsDelta === 30)).toBe(true);
  });

  it('로테이션 — 현재 창 활성 언덕만 홀딩 크레딧 (FR-K4)', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = `kothrot-${randomUUID().slice(0, 8)}`;
    const event = await createLiveEvent(ctx.app, user.headers, slug, {
      koth: {
        holdRatePerSec: 1,
        rotation: { enabled: true, intervalMin: 30 },
      },
    });
    const challenge = await createChallenge(ctx.app, user.headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
      config: { flag: { type: 'static', value: 'FLAGSTORM{koth-rot}' } },
    });
    await createTeam(ctx.app, user.headers, slug, 'Rot Team');
    const hill1 = await createHill(slug, user.headers, {
      name: 'Rot Hill 1',
      holdRatePerSec: 2,
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });
    const hill2 = await createHill(slug, user.headers, {
      name: 'Rot Hill 2',
      holdRatePerSec: 5,
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });
    await captureHill(slug, hill1.id, user.headers, {
      flag: 'FLAGSTORM{koth-rot}',
    });
    await captureHill(slug, hill2.id, user.headers, {
      flag: 'FLAGSTORM{koth-rot}',
    });

    // 양 언덕 홀딩 백데이트 (130 정수초 — 에폭 정렬 now로 결정적)
    const now = alignedNow();
    await ctx.db
      .update(hillStates)
      .set({ heldSince: new Date(now.getTime() - 130_000) })
      .where(inArray(hillStates.hillId, [hill1.id, hill2.id]));

    // 윈도우 0 — 활성 언덕 = 정렬 순서 첫 언덕 (hill1)만 크레딧
    const evs = await accrueKothHoldPoints(ctx.deps, event.id, now);
    expect(evs.length).toBeGreaterThan(0);
    expect(evs.every((e) => e.subject.hillId === hill1.id)).toBe(true);
    // 요율 2 × 130 정수초 = 260 (hill2 요율 5는 크레딧 없음)
    expect(evs.reduce((s, e) => s + e.pointsDelta, 0)).toBe(260);
  });

  it('자동 해제 — 유예(기본 10분) 초과 홀더 해제 + 홀딩 정산 (FR-K8)', async () => {
    const { event, slug, headers } = await freshEvent('kothar');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
      config: { flag: { type: 'static', value: 'FLAGSTORM{koth-ar}' } },
    });
    const team = await createTeam(ctx.app, headers, slug, 'AFK Team');
    const hill = await createHill(slug, headers, {
      name: 'AutoRel Hill',
      holdRatePerSec: 2,
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
    });
    await captureHill(slug, hill.id, headers, { flag: 'FLAGSTORM{koth-ar}' });

    // 홀딩 시작을 유예(10분) 초과로 백데이트 — 11분 전 (에폭 정렬 now)
    const now = alignedNow();
    await ctx.db
      .update(hillStates)
      .set({ heldSince: new Date(now.getTime() - 11 * 60_000) })
      .where(eq(hillStates.hillId, hill.id));

    const released = await autoReleaseKothHills(ctx.deps, event.id, now);
    expect(released).toHaveLength(1);
    expect(released[0].hillId).toBe(hill.id);
    expect(released[0].ownerTeamId).toBe(team.id);
    // 홀딩 정산: 11분 = 660 정수초 × 요율 2 = 1320
    expect(
      released[0].settledEvents.reduce((s, e) => s + e.pointsDelta, 0),
    ).toBe(1320);

    // 소유권 해제 + capturedCount 보존
    const [state] = await ctx.db
      .select()
      .from(hillStates)
      .where(eq(hillStates.hillId, hill.id));
    expect(state.ownerTeamId).toBeNull();
    expect(state.heldSince).toBeNull();
    expect(state.capturedCount).toBe(1);

    // 감사 로그 + 피드 발행
    const logs = await ctx.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.eventId, event.id));
    expect(logs.map((l) => l.action)).toContain('hill.auto_released');
    expect(
      ctx.publisher.feedItems.some((f) => f.item.text.includes('auto-released')),
    ).toBe(true);

    // 재실행 — 홀더 없음 → 해제 없음 (멱등)
    const again = await autoReleaseKothHills(ctx.deps, event.id, now);
    expect(again).toHaveLength(0);
  });

  it('이벤트 종료 후 크레딧 중단 (L-4) — finished: 홀딩/토큰/자동 해제 skip', async () => {
    const { event, slug, headers } = await freshEvent('kothend');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
      config: { flag: { type: 'static', value: 'FLAGSTORM{koth-end}' } },
    });
    const team = await createTeam(ctx.app, headers, slug, 'End Team');
    const hill = await createHill(slug, headers, {
      name: 'End Hill',
      holdRatePerSec: 2,
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
      config: { tokenEnabled: true, ttlSec: 10, bonus: 25 },
    });
    await captureHill(slug, hill.id, headers, {
      flag: 'FLAGSTORM{koth-end}',
    });
    await ctx.db
      .update(hillStates)
      .set({ heldSince: new Date(Date.now() - 130_000) })
      .where(eq(hillStates.hillId, hill.id));

    // 이벤트를 finished로 전이 (live → finished 허용 전이)
    const patch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers,
      payload: { status: 'finished' },
    });
    expect(patch.statusCode).toBe(200);

    // 토큰(ttl 10s) 만료 이후 시각 — 종료 상태면 크레딧 모두 skip
    const later = new Date(Date.now() + 11_000);
    expect(await accrueKothHoldPoints(ctx.deps, event.id, later)).toHaveLength(0);
    expect(
      await accrueKothCaptureTokens(ctx.deps, event.id, later),
    ).toHaveLength(0);
    expect(await autoReleaseKothHills(ctx.deps, event.id, later)).toHaveLength(0);

    // 소유권은 그대로 (크레딧만 중단 — 상태 변경 없음)
    const [state] = await ctx.db
      .select()
      .from(hillStates)
      .where(eq(hillStates.hillId, hill.id));
    expect(state.ownerTeamId).toBe(team.id);
  });

  // ─────────────────────────────────────────────
  // L9/M4 T7 통합 — 병합 틱 + hill_captured/released 규칙 트리거
  // ─────────────────────────────────────────────

  it('accrueKothTick — 홀딩+토큰 보너스 단일 패스/단일 발행 (L9)', async () => {
    const { event, slug, headers } = await freshEvent('kothtick');
    const challenge = await createChallenge(ctx.app, headers, slug, {
      slug: 'c',
      title: 'C',
      description: 'd',
      category: 'koth',
      points: 10,
      config: { flag: { type: 'static', value: 'FLAGSTORM{koth-tick}' } },
    });
    await createTeam(ctx.app, headers, slug, 'Tick Team');
    const hill = await createHill(slug, headers, {
      name: 'Tick Hill',
      holdRatePerSec: 2,
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
      config: { tokenEnabled: true, ttlSec: 10, bonus: 20 },
    });
    const cap = (
      await captureHill(slug, hill.id, headers, {
        flag: 'FLAGSTORM{koth-tick}',
      })
    ).json() as CaptureHillResponse;
    expect(cap.captured).toBe(true);

    // 토큰(ttl 10s) 만료 + 홀딩 65 정수초 — 동일 평가 시각에서 둘 다 Generation.
    // tickNow를 60초 경계로 올림 정렬(ceil) — 토큰 만료(issuedAt+10s) 이후이면서
    // endAligned 절단이 없는 결정적 홀딩 크레딧(65초)을 보장한다.
    const tickNow = new Date(
      Math.ceil((new Date(cap.token!.issuedAt).getTime() + 11_000) / 60_000) *
        60_000,
    );
    await ctx.db
      .update(hillStates)
      .set({ heldSince: new Date(tickNow.getTime() - 65_000) })
      .where(eq(hillStates.hillId, hill.id));

    const publishesBefore = ctx.publisher.leaderboards.length;
    const evs = await accrueKothTick(ctx.deps, event.id, tickNow);
    const holds = evs.filter((e) => e.type === 'KOTH_HOLD');
    const bonuses = evs.filter((e) => e.type === 'KOTH_CAPTURE_BONUS');
    // 홀딩: 요율 2 × 65 정수초 = 130 / 토큰: 만료 + 소유 유지 → 20
    expect(holds.reduce((s, e) => s + e.pointsDelta, 0)).toBe(130);
    expect(bonuses).toHaveLength(1);
    expect(bonuses[0].pointsDelta).toBe(20);
    expect(bonuses[0].teamId).toBe(cap.token!.teamId);
    // 단일 배칭 — 리더보드 발행 1회 (기존 두 함수 순차 호출은 2회)
    expect(ctx.publisher.leaderboards.length).toBe(publishesBefore + 1);
  });

  it('hill_captured 규칙 트리거 — 캡처 배치에 규칙 초안 병합 + 알림 중계 (M4 T7)', async () => {
    const ruleCtx = await buildHillsTestApp({
      ruleEvents: [
        {
          type: 'KOTH_CAPTURE_BONUS',
          pointsDelta: 15,
          // 고유 멱등 키 — 공유 DB의 타 테스트 기본 키(`fake-rule:*`) 충돌 방지
          idempotencyKey: `fake-rule-hillcap-${randomUUID()}`,
        },
      ],
      ruleNotifications: [{ channel: 'feed', message: 'hill capture rule fired' }],
    });
    try {
      const user = await registerUser(ruleCtx.app);
      await promoteToOrganizer(ruleCtx.db, user.id);
      const slug = `kothrule-${randomUUID().slice(0, 8)}`;
      await createLiveEvent(ruleCtx.app, user.headers, slug, {
        koth: { holdRatePerSec: 1 },
      });
      // 규칙 부여 (scoringRules는 이벤트 컬럼 — PATCH로 설정, priority 포함)
      const patch = await ruleCtx.app.inject({
        method: 'PATCH',
        url: `/api/events/${slug}`,
        headers: user.headers,
        payload: {
          scoringRules: [
            {
              id: 'rule-hill-capture',
              name: 'Hill capture bonus',
              enabled: true,
              trigger: 'hill_captured',
              conditions: [],
              effects: [{ type: 'add_points', points: 15 }],
              version: 1,
              priority: 10,
            },
          ],
        },
      });
      expect(patch.statusCode).toBe(200);

      await createTeam(ruleCtx.app, user.headers, slug, 'Rule Capture Team');
      const challenge = await createChallenge(ruleCtx.app, user.headers, slug, {
        slug: 'c',
        title: 'C',
        description: 'd',
        category: 'koth',
        points: 10,
        config: { flag: { type: 'static', value: 'FLAGSTORM{koth-rule-cap}' } },
      });
      const hillRes = await ruleCtx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/hills`,
        headers: user.headers,
        payload: {
          name: 'Rule Capture Hill',
          captureCondition: { type: 'flag_submit', challengeId: challenge.id },
        },
      });
      expect(hillRes.statusCode).toBe(201);
      const hill = hillRes.json() as Hill;

      const capRes = await ruleCtx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/hills/${hill.id}/capture`,
        headers: user.headers,
        payload: { flag: 'FLAGSTORM{koth-rule-cap}' },
      });
      expect(capRes.statusCode).toBe(200);
      const cap = capRes.json() as CaptureHillResponse;
      expect(cap.captured).toBe(true);
      // 규칙 초안이 캡처 배치에 병합 (단일 원장 append)
      expect(
        cap.scoringEvents.some(
          (e) => e.type === 'KOTH_CAPTURE_BONUS' && e.pointsDelta === 15,
        ),
      ).toBe(true);
      // 규칙 알림 중계 (feed)
      expect(
        ruleCtx.publisher.feedItems.some(
          (f) => f.item.text === 'hill capture rule fired',
        ),
      ).toBe(true);
      // 트리거 호출 기록 — hill_captured + 결정적 uniqueRef
      const captureCall = ruleCtx.rules.calls.find(
        (c) => c.trigger.trigger === 'hill_captured',
      );
      expect(captureCall).toBeDefined();
      expect(captureCall!.trigger.subject).toMatchObject({
        hillId: hill.id,
        teamSlug: expect.any(String),
      });
      expect(String(captureCall!.trigger.subject.uniqueRef)).toMatch(
        /^hill_capture:/,
      );
    } finally {
      await ruleCtx.close();
    }
  });

  it('hill_released 규칙 트리거 — 자동 해제 정산 배치에 규칙 초안 병합 (M4 T7)', async () => {
    const ruleCtx = await buildHillsTestApp({
      ruleEvents: [
        {
          type: 'KOTH_CAPTURE_BONUS',
          pointsDelta: 7,
          // 고유 멱등 키 — 공유 DB의 타 테스트 기본 키(`fake-rule:*`) 충돌 방지
          idempotencyKey: `fake-rule-hillrel-${randomUUID()}`,
        },
      ],
    });
    try {
      const user = await registerUser(ruleCtx.app);
      await promoteToOrganizer(ruleCtx.db, user.id);
      const slug = `kothrule-rel-${randomUUID().slice(0, 8)}`;
      const event = await createLiveEvent(ruleCtx.app, user.headers, slug, {
        koth: { holdRatePerSec: 1 },
      });
      const patch = await ruleCtx.app.inject({
        method: 'PATCH',
        url: `/api/events/${slug}`,
        headers: user.headers,
        payload: {
          scoringRules: [
            {
              id: 'rule-hill-release',
              name: 'Hill release bonus',
              enabled: true,
              trigger: 'hill_released',
              conditions: [],
              effects: [{ type: 'add_points', points: 7 }],
              version: 1,
            },
          ],
        },
      });
      expect(patch.statusCode).toBe(200);

      await createTeam(ruleCtx.app, user.headers, slug, 'Rule Release Team');
      const challenge = await createChallenge(ruleCtx.app, user.headers, slug, {
        slug: 'c',
        title: 'C',
        description: 'd',
        category: 'koth',
        points: 10,
        config: { flag: { type: 'static', value: 'FLAGSTORM{koth-rule-rel}' } },
      });
      const hillRes = await ruleCtx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/hills`,
        headers: user.headers,
        payload: {
          name: 'Rule Release Hill',
          holdRatePerSec: 2,
          captureCondition: { type: 'flag_submit', challengeId: challenge.id },
        },
      });
      expect(hillRes.statusCode).toBe(201);
      const hill = hillRes.json() as Hill;

      await ruleCtx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/hills/${hill.id}/capture`,
        headers: user.headers,
        payload: { flag: 'FLAGSTORM{koth-rule-rel}' },
      });

      // 홀딩 시작 백데이트 (유예 기본 10분 초과 — 11분 전, 에폭 정렬 기준)
      const releasedNow = alignedNow();
      await ruleCtx.db
        .update(hillStates)
        .set({ heldSince: new Date(releasedNow.getTime() - 11 * 60_000) })
        .where(eq(hillStates.hillId, hill.id));

      const released = await autoReleaseKothHills(
        ruleCtx.deps,
        event.id,
        releasedNow,
      );
      expect(released).toHaveLength(1);
      // 정산(홀딩 660초 × 요율 2 = 1320) + 규칙 초안(7)이 단일 배치
      expect(
        released[0].settledEvents.some((e) => e.pointsDelta === 7),
      ).toBe(true);
      expect(
        released[0].settledEvents
          .filter((e) => e.type === 'KOTH_HOLD')
          .reduce((s, e) => s + e.pointsDelta, 0),
      ).toBe(1320);
      const releaseCall = ruleCtx.rules.calls.find(
        (c) => c.trigger.trigger === 'hill_released',
      );
      expect(releaseCall).toBeDefined();
      expect(String(releaseCall!.trigger.subject.uniqueRef)).toMatch(
        /^hill_release:/,
      );
    } finally {
      await ruleCtx.close();
    }
  });
});