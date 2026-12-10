/**
 * 제출 플로우 통합 테스트 — 정답 채점, 멱등성, 레이트 리밋, 권한, 상태 게이트,
 * 힌트 구매, 규칙 오버레이. fake 엔진(FakeJeopardyEngine)으로 결정론적 검증.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { ScoringEvent, SubmitFlagResponse } from '@flagstorm/shared';
import { auditLog, submissions } from '../src/db/schema.js';
import { buildTestApp, createLiveEvent, registerUser, type TestContext } from './helpers.js';

const FLAG = 'FLAGSTORM{test-flag-123}';

describe('제출 API', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  /** 이벤트(live) + 문제(static 플래그) + 팀(생성자가 captain) 준비 */
  async function freshScenario(options: {
    challengePoints?: number;
    firstBloodBonus?: number;
    rateLimit?: number;
    hints?: Array<{ id: string; text: string; cost: number }>;
    eventStatus?: 'draft' | 'published' | 'live';
  } = {}) {
    const user = await registerUser(ctx.app);
    const slug = `sub-${randomUUID().slice(0, 8)}`;
    const config: Record<string, unknown> = {};
    if (options.rateLimit !== undefined) {
      config.rateLimits = { submissionsPerMinPerTeam: options.rateLimit };
    }
    if (options.firstBloodBonus !== undefined) {
      config.jeopardy = { firstBloodBonus: options.firstBloodBonus };
    }
    let eventId: string;
    if (options.eventStatus && options.eventStatus !== 'live') {
      // 상태 전이 없이 생성만 (draft/published 유지)
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/events',
        headers: user.headers,
        payload: { slug, name: `Event ${slug}`, modes: ['jeopardy'], config },
      });
      expect(created.statusCode).toBe(201);
      eventId = (created.json() as { id: string }).id;
      if (options.eventStatus === 'published') {
        const patch = await ctx.app.inject({
          method: 'PATCH',
          url: `/api/events/${slug}`,
          headers: user.headers,
          payload: { status: 'published' },
        });
        expect(patch.statusCode).toBe(200);
      }
    } else {
      const event = await createLiveEvent(ctx.app, user.headers, slug, config);
      eventId = event.id;
    }

    const challengePayload: Record<string, unknown> = {
      slug: 'main-chal',
      title: 'Main Challenge',
      description: 'A test challenge',
      category: 'web',
      points: options.challengePoints ?? 100,
      config: {
        flag: { type: 'static', value: FLAG },
        ...(options.hints ? { hints: options.hints } : {}),
      },
    };
    const challenge = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers: user.headers,
      payload: challengePayload,
    });
    expect(challenge.statusCode).toBe(201);

    const team = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams`,
      headers: user.headers,
      payload: { name: 'Submit Team' },
    });
    expect(team.statusCode).toBe(201);

    return {
      user,
      slug,
      eventId,
      team: team.json() as { id: string; slug: string },
    };
  }

  it('정답 제출 — 채점 이벤트 + 점수 + 피드/리더보드 발행', async () => {
    const { user, slug } = await freshScenario({
      challengePoints: 100,
      firstBloodBonus: 50,
    });
    // 공유 컨텍스트이므로 상대값으로 검증
    const feedBefore = ctx.publisher.feedItems.length;
    const appliedBefore = ctx.leaderboard.applied.length;
    const lbBefore = ctx.publisher.leaderboards.length;

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: `k-${randomUUID()}`, payload: FLAG },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as SubmitFlagResponse;

    expect(body.submission.result).toBe('correct');
    expect(body.submission.kind).toBe('flag');
    // FLAG_SOLVED(100) + FIRST_BLOOD(50)
    expect(body.submission.pointsAwarded).toBe(150);
    expect(body.scoringEvents).toHaveLength(2);
    expect(body.scoringEvents.map((e: ScoringEvent) => e.type)).toEqual([
      'FLAG_SOLVED',
      'FIRST_BLOOD',
    ]);
    expect(body.teamScoreAfter).toBe(150);
    expect(body.firstBlood).toBe(true);

    // 발행 확인 (정답 1건 → 피드 1건, 채점 이벤트 2건 → 리더보드 반영 2회)
    expect(ctx.publisher.feedItems.length).toBe(feedBefore + 1);
    const feedItem = ctx.publisher.feedItems[feedBefore].item;
    expect(feedItem.kind).toBe('flag_solved');
    expect(feedItem.challengeSlug).toBe('main-chal');
    expect(ctx.leaderboard.applied.length).toBe(appliedBefore + 2);
    expect(ctx.publisher.leaderboards.length).toBe(lbBefore + 2);

    // 엔진 호출 계약 확인
    expect(ctx.jeopardy.solveCalls).toHaveLength(1);
    expect(ctx.jeopardy.solveCalls[0].isFirstBloodOverall).toBe(true);
    expect(ctx.jeopardy.validateCalls[0].flag).toEqual({
      type: 'static',
      value: FLAG,
    });
    expect(ctx.jeopardy.validateCalls[0].eventSecret).toBe(
      'test-event-flag-secret-123456',
    );
  });

  it('오답 제출 — incorrect + 점수 0 + 채점 이벤트 없음', async () => {
    const { user, slug } = await freshScenario();
    const feedBefore = ctx.publisher.feedItems.length;
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: `k-${randomUUID()}`, payload: 'WRONG{flag}' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as SubmitFlagResponse;
    expect(body.submission.result).toBe('incorrect');
    expect(body.submission.pointsAwarded).toBe(0);
    expect(body.scoringEvents).toHaveLength(0);
    expect(body.teamScoreAfter).toBe(0);
    expect(body.firstBlood).toBeUndefined();
    // 오답은 피드 발행 없음 (공유 컨텍스트 — 상대값으로 검증)
    expect(ctx.publisher.feedItems.length).toBe(feedBefore);
  });

  it('멱등성 — 같은 idempotencyKey 재시도는 동일 결과, 점수 중복 없음', async () => {
    const { user, slug } = await freshScenario({ firstBloodBonus: 25 });
    const key = `idem-${randomUUID()}`;
    const first = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: key, payload: FLAG },
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as SubmitFlagResponse;
    expect(firstBody.submission.pointsAwarded).toBe(125);

    // 같은 키 재시도 — 동일 제출 반환, 재채점 없음
    const second = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: key, payload: FLAG },
    });
    expect(second.statusCode).toBe(200);
    const secondBody = second.json() as SubmitFlagResponse;
    expect(secondBody.submission.id).toBe(firstBody.submission.id);
    expect(secondBody.scoringEvents).toHaveLength(0); // 재채점 없음
    expect(secondBody.teamScoreAfter).toBe(firstBody.teamScoreAfter); // 점수 중복 없음

    // DB에도 제출 행 1개
    const rows = await ctx.db
      .select({ id: submissions.id })
      .from(submissions)
      .where(eq(submissions.idempotencyKey, key));
    expect(rows).toHaveLength(1);
  });

  it('레이트 리밋 초과 — 429 + Retry-After + 감사 로그', async () => {
    const { user, slug, eventId, team } = await freshScenario({ rateLimit: 2 });
    // 한 팀-문제당 정답 1회 제약(부분 유니크 인덱스)과 겹치지 않게
    // 오답 제출로 레이트 리밋만 검증한다.
    const payloads = [FLAG, 'wrong-1', 'wrong-2'];
    for (let i = 0; i < 2; i++) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/main-chal/submit`,
        headers: user.headers,
        payload: {
          idempotencyKey: `rl-${i}-${randomUUID()}`,
          payload: payloads[i],
        },
      });
      expect(res.statusCode).toBe(200);
    }
    const limited = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: `rl-2-${randomUUID()}`, payload: FLAG },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    // 감사 기록 (FR-J9)
    const auditRows = await ctx.db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.action, 'submission.rate_limited'));
    expect(auditRows.length).toBeGreaterThanOrEqual(1);

    // Redis 카운터 확인
    const count = await ctx.redis.get(`rl:${eventId}:${team.id}:submits`);
    expect(Number(count)).toBe(3);
  });

  it('권한 — 팀 없는 사용자는 403, 미인증은 401', async () => {
    const { slug } = await freshScenario();
    const outsider = await registerUser(ctx.app);

    const forbidden = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: outsider.headers,
      payload: { idempotencyKey: `k-${randomUUID()}`, payload: FLAG },
    });
    expect(forbidden.statusCode).toBe(403);

    const unauth = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      payload: { idempotencyKey: `k-${randomUUID()}`, payload: FLAG },
    });
    expect(unauth.statusCode).toBe(401);
  });

  it('상태 게이트 — draft 이벤트 제출 409, live 전이 후 200', async () => {
    const { user, slug } = await freshScenario({ eventStatus: 'draft' });
    const draftRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: `k-${randomUUID()}`, payload: FLAG },
    });
    expect(draftRes.statusCode).toBe(409);

    await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: user.headers,
      payload: { status: 'published' },
    });
    await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: user.headers,
      payload: { status: 'live' },
    });
    const liveRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: `k-${randomUUID()}`, payload: FLAG },
    });
    expect(liveRes.statusCode).toBe(200);
  });

  it('힌트 구매 — HINT_COST 차감 + 중복 구매 409 + 감사 로그', async () => {
    const { user, slug } = await freshScenario({
      hints: [
        { id: 'h1', text: '웹 개발자 도구를 사용해 보세요', cost: 20 },
        { id: 'h2', text: '소스 코드를 살펴보세요', cost: 30 },
      ],
    });
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/hints/h1/buy`,
      headers: user.headers,
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      submission: { kind: string; pointsAwarded: number; result: string };
      scoringEvents: ScoringEvent[];
      teamScoreAfter: number;
    };
    expect(body.submission.kind).toBe('hint_purchase');
    expect(body.submission.pointsAwarded).toBe(-20);
    expect(body.scoringEvents).toHaveLength(1);
    expect(body.scoringEvents[0].type).toBe('HINT_COST');
    expect(body.scoringEvents[0].pointsDelta).toBe(-20);
    expect(body.teamScoreAfter).toBe(-20);

    // 같은 힌트 재구매 — 409
    const again = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/hints/h1/buy`,
      headers: user.headers,
    });
    expect(again.statusCode).toBe(409);

    // 다른 힌트 구매는 허용
    const other = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/hints/h2/buy`,
      headers: user.headers,
    });
    expect(other.statusCode).toBe(201);
    expect((other.json() as { teamScoreAfter: number }).teamScoreAfter).toBe(-50);

    // 감사 로그
    const auditRows = await ctx.db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.action, 'challenge.hint_purchased'));
    expect(auditRows.length).toBeGreaterThanOrEqual(2);

    // 리더보드 반영
    expect(ctx.leaderboard.applied.length).toBeGreaterThanOrEqual(2);
  });

  it('규칙 오버레이 — RULE_EFFECT 이벤트가 점수에 합산된다', async () => {
    const ruleCtx = await buildTestApp({
      ruleEvents: [
        { type: 'RULE_EFFECT', pointsDelta: 25, idempotencyKey: 'rule-effect-test' },
      ],
    });
    try {
      const user = await registerUser(ruleCtx.app);
      const slug = `rule-${randomUUID().slice(0, 8)}`;
      await createLiveEvent(ruleCtx.app, user.headers, slug);
      await ruleCtx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges`,
        headers: user.headers,
        payload: {
          slug: 'rule-chal',
          title: 'Rule Chal',
          description: 'd',
          category: 'misc',
          points: 100,
          config: { flag: { type: 'static', value: FLAG } },
        },
      });
      await ruleCtx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/teams`,
        headers: user.headers,
        payload: { name: 'Rule Team' },
      });
      const res = await ruleCtx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/rule-chal/submit`,
        headers: user.headers,
        payload: { idempotencyKey: `k-${randomUUID()}`, payload: FLAG },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as SubmitFlagResponse;
      // FLAG_SOLVED(100) + FIRST_BLOOD(0, 기본 보너스 없음) + RULE_EFFECT(25)
      expect(body.scoringEvents.map((e: ScoringEvent) => e.type)).toContain(
        'RULE_EFFECT',
      );
      expect(body.submission.pointsAwarded).toBe(125);
      expect(body.teamScoreAfter).toBe(125);

      // 규칙 평가기 호출 계약: trigger + subject
      const call = ruleCtx.rules.calls[0];
      expect(call.trigger.trigger).toBe('flag_submitted');
      expect(call.trigger.subject).toMatchObject({
        category: 'misc',
        points: 100,
        challengeSlug: 'rule-chal',
      });
      expect(typeof call.trigger.subject.teamSlug).toBe('string');
    } finally {
      await ruleCtx.close();
    }
  });

  it('본문 검증 — idempotencyKey/payload 누락 시 400', async () => {
    const { user, slug } = await freshScenario();
    const missingKey = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { payload: FLAG },
    });
    expect(missingKey.statusCode).toBe(400);

    const missingPayload = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: 'k1' },
    });
    expect(missingPayload.statusCode).toBe(400);
  });
});