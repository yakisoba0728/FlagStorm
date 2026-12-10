/**
 * 제출 플로우 통합 테스트 — 정답 채점, 멱등성, 레이트 리밋, 권한, 상태 게이트,
 * 힌트 구매, 규칙 오버레이. fake 엔진(FakeJeopardyEngine)으로 결정론적 검증.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { ScoringEvent, SubmitFlagResponse } from '@flagstorm/shared';
import { auditLog, submissions } from '../src/db/schema.js';
import {
  buildTestApp,
  createLiveEvent,
  promoteToOrganizer,
  registerUser,
  type TestContext,
} from './helpers.js';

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
    hints?: Array<{
      id: string;
      text: string;
      cost: number;
      revealAt?:
        | { type: 'time'; at: string }
        | { type: 'manual' };
    }>;
    eventStatus?: 'draft' | 'published' | 'live';
    /** FR-J10 — 힌트 환불 정책 (미지정 시 기본 'none') */
    hintRefundPolicy?: 'none' | 'full';
  } = {}) {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = `sub-${randomUUID().slice(0, 8)}`;
    const config: Record<string, unknown> = {};
    if (options.rateLimit !== undefined) {
      config.rateLimits = { submissionsPerMinPerTeam: options.rateLimit };
    }
    if (options.firstBloodBonus !== undefined) {
      config.jeopardy = { firstBloodBonus: options.firstBloodBonus };
    }
    if (options.hintRefundPolicy !== undefined) {
      config.jeopardy = {
        ...((config.jeopardy as Record<string, unknown> | undefined) ?? {}),
        hintRefundPolicy: options.hintRefundPolicy,
      };
    }
    let eventId: string;
    if (options.eventStatus && options.eventStatus !== 'live') {
      // 생성(기본 published) 후 시나리오 상태에 맞는 전이만 수행
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/events',
        headers: user.headers,
        payload: { slug, name: `Event ${slug}`, modes: ['jeopardy'], config },
      });
      expect(created.statusCode).toBe(201);
      eventId = (created.json() as { id: string }).id;
      if (options.eventStatus === 'draft') {
        // M1 gap 이후 생성 기본값은 published — draft 시나리오는 명시적 전이 필요
        const patch = await ctx.app.inject({
          method: 'PATCH',
          url: `/api/events/${slug}`,
          headers: user.headers,
          payload: { status: 'draft' },
        });
        expect(patch.statusCode).toBe(200);
      }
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
      challenge: challenge.json() as { id: string; slug: string },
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

    // 발행 확인 (정답 1건 → 피드 1건, 채점 이벤트 2건 반영 → 리더보드 발행 1회)
    expect(ctx.publisher.feedItems.length).toBe(feedBefore + 1);
    const feedItem = ctx.publisher.feedItems[feedBefore].item;
    expect(feedItem.kind).toBe('flag_solved');
    expect(feedItem.challengeSlug).toBe('main-chal');
    expect(ctx.leaderboard.applied.length).toBe(appliedBefore + 2);
    // 리더보드는 제출당 1회 배칭 발행 (이전: 채점 이벤트당 1회)
    expect(ctx.publisher.leaderboards.length).toBe(lbBefore + 1);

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

  it('힌트 환불 (FR-J10) — hintRefundPolicy=full이면 정답 시 HINT_COST 합을 HINT_REFUND로 환불', async () => {
    // 정책='full' — 힌트(cost 10) 구매 후 정답 제출 → 환불 이벤트
    const full = await freshScenario({
      hintRefundPolicy: 'full',
      hints: [{ id: 'h1', text: 'Hint one', cost: 10 }],
    });
    const buy = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${full.slug}/challenges/main-chal/hints/h1/buy`,
      headers: full.user.headers,
      payload: {},
    });
    expect(buy.statusCode).toBe(201);

    const solved = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${full.slug}/challenges/main-chal/submit`,
      headers: full.user.headers,
      payload: { idempotencyKey: `refund-${randomUUID()}`, payload: FLAG },
    });
    expect(solved.statusCode).toBe(200);
    const solvedBody = solved.json() as SubmitFlagResponse;
    expect(solvedBody.submission.result).toBe('correct');
    const refund = solvedBody.scoringEvents.find(
      (e: ScoringEvent) => e.type === 'HINT_REFUND',
    );
    expect(refund).toBeDefined();
    expect(refund?.pointsDelta).toBe(10);
    // pointsAwarded = FLAG_SOLVED(100) + HINT_REFUND(10)
    expect(solvedBody.submission.pointsAwarded).toBe(110);
    // 팀 총점 = HINT_COST(-10) + FLAG_SOLVED(+100) + HINT_REFUND(+10) = 100
    expect(solvedBody.teamScoreAfter).toBe(100);

    // 정책 미지정(기본 'none') — 환불 이벤트 없음 (비용만 차감)
    const none = await freshScenario({
      hints: [{ id: 'h1', text: 'Hint one', cost: 10 }],
    });
    const buyNone = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${none.slug}/challenges/main-chal/hints/h1/buy`,
      headers: none.user.headers,
      payload: {},
    });
    expect(buyNone.statusCode).toBe(201);
    const solvedNone = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${none.slug}/challenges/main-chal/submit`,
      headers: none.user.headers,
      payload: { idempotencyKey: `norefund-${randomUUID()}`, payload: FLAG },
    });
    expect(solvedNone.statusCode).toBe(200);
    const noneBody = solvedNone.json() as SubmitFlagResponse;
    expect(
      noneBody.scoringEvents.some((e: ScoringEvent) => e.type === 'HINT_REFUND'),
    ).toBe(false);
    // 팀 총점 = HINT_COST(-10) + FLAG_SOLVED(+100) = 90
    expect(noneBody.teamScoreAfter).toBe(90);
  });

  it('멱등 재전송 채점 재개 (M-4) — pending 행은 재시도 시 채점된다 (크래시 복구)', async () => {
    const { user, slug, eventId, challenge, team } = await freshScenario();
    // 첫 요청이 INSERT 후 채점 완료를 전방에 종료된 시뮬레이션 —
    // pending 상태 제출 행을 직접 삽입한다 (크래시 잔존 행).
    await ctx.db.insert(submissions).values({
      eventId,
      teamId: team.id,
      challengeId: challenge.id,
      kind: 'flag',
      payload: FLAG,
      idempotencyKey: 'resume-key-1',
      result: 'pending',
      pointsAwarded: 0,
      meta: {},
    });

    // 같은 멱등성 키 재시도 — 채점 재개 (정답 플래그 → correct + 채점 이벤트)
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: 'resume-key-1', payload: FLAG },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as SubmitFlagResponse;
    expect(body.submission.result).toBe('correct');
    expect(body.scoringEvents.length).toBeGreaterThan(0);
    expect(
      body.scoringEvents.some((e: ScoringEvent) => e.type === 'FLAG_SOLVED'),
    ).toBe(true);
    expect(body.teamScoreAfter).toBeGreaterThanOrEqual(100);

    // 재개 후 같은 키 재재전송 — 이미 채점 완료 (재채점 없음)
    const again = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: 'resume-key-1', payload: FLAG },
    });
    expect(again.statusCode).toBe(200);
    const againBody = again.json() as SubmitFlagResponse;
    expect(againBody.submission.id).toBe(body.submission.id);
    expect(againBody.scoringEvents).toHaveLength(0);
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
        {
          type: 'RULE_EFFECT',
          pointsDelta: 25,
          // 영속 DB(컨테이너 재사용) 전제 — 멱등 키는 실행마다 고유해야 한다
          idempotencyKey: `rule-effect-${randomUUID()}`,
        },
      ],
    });
    try {
      const user = await registerUser(ruleCtx.app);
      await promoteToOrganizer(ruleCtx.db, user.id);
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
      // 규칙 초안 계약 필드 — 누락 시 eventId='' / 멱등키 퇴화
      expect(typeof call.trigger.subject.eventId).toBe('string');
      expect(typeof call.trigger.subject.teamId).toBe('string');
      expect(typeof call.trigger.subject.uniqueRef).toBe('string');
    } finally {
      await ruleCtx.close();
    }
  });

  it('규칙 알림 — notifications가 피드/공지 브로드캐스트로 전달된다', async () => {
    const notifCtx = await buildTestApp({
      ruleNotifications: [
        { channel: 'feed', message: '피드 알림 테스트' },
        { channel: 'announcement', message: '공지 알림 테스트' },
      ],
    });
    try {
      const user = await registerUser(notifCtx.app);
      await promoteToOrganizer(notifCtx.db, user.id);
      const slug = `notif-${randomUUID().slice(0, 8)}`;
      await createLiveEvent(notifCtx.app, user.headers, slug);
      await notifCtx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges`,
        headers: user.headers,
        payload: {
          slug: 'notif-chal',
          title: 'Notif',
          description: 'd',
          category: 'misc',
          points: 100,
          config: { flag: { type: 'static', value: FLAG } },
        },
      });
      await notifCtx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/teams`,
        headers: user.headers,
        payload: { name: 'Notif Team' },
      });

      const feedBefore = notifCtx.publisher.feedItems.length;
      const annBefore = notifCtx.publisher.announcements.length;
      const res = await notifCtx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/notif-chal/submit`,
        headers: user.headers,
        payload: { idempotencyKey: `k-${randomUUID()}`, payload: FLAG },
      });
      expect(res.statusCode).toBe(200);

      // 정답 피드 1건 + 규칙 알림(feed 채널) 1건
      expect(notifCtx.publisher.feedItems.length).toBe(feedBefore + 2);
      const sysItem = notifCtx.publisher.feedItems[feedBefore + 1].item;
      expect(sysItem.kind).toBe('system');
      expect(sysItem.text).toBe('피드 알림 테스트');

      // announcement 채널 → WS 브로드캐스트 (영속화 없음)
      expect(notifCtx.publisher.announcements.length).toBe(annBefore + 1);
      const ann = notifCtx.publisher.announcements[annBefore];
      expect(ann.eventSlug).toBe(slug);
      expect(ann.announcement.body).toBe('공지 알림 테스트');
    } finally {
      await notifCtx.close();
    }
  });

  it('힌트 revealAt 게이트 — time은 공개 시각 이후만, manual은 상시 허용', async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { user, slug } = await freshScenario({
      hints: [
        {
          id: 'future-hint',
          text: '미래 힌트',
          cost: 10,
          revealAt: { type: 'time', at: future },
        },
        {
          id: 'past-hint',
          text: '과거 힌트',
          cost: 10,
          revealAt: { type: 'time', at: past },
        },
        { id: 'manual-hint', text: '수동 힌트', cost: 10, revealAt: { type: 'manual' } },
      ],
    });

    // time + 미래 시각 — 미공개 → 409
    const tooEarly = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/hints/future-hint/buy`,
      headers: user.headers,
    });
    expect(tooEarly.statusCode).toBe(409);

    // time + 과거 시각 — 구매 가능, 응답에 힌트 본문 포함
    const pastOk = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/hints/past-hint/buy`,
      headers: user.headers,
    });
    expect(pastOk.statusCode).toBe(201);
    const pastBody = pastOk.json() as {
      hint: { id: string; text: string; cost: number };
    };
    expect(pastBody.hint).toEqual({ id: 'past-hint', text: '과거 힌트', cost: 10 });

    // manual — 상시 허용 (구매 자체가 공개 메커니즘)
    const manualOk = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/main-chal/hints/manual-hint/buy`,
      headers: user.headers,
    });
    expect(manualOk.statusCode).toBe(201);
  });

  it('제출 경로 파라미터 — 슬러그 또는 uuid 이중 해석 (Stream D 계약)', async () => {
    const { user, slug, challenge } = await freshScenario({
      hints: [{ id: 'h1', text: '도움말 힌트', cost: 15 }],
    });

    // uuid로 플래그 제출
    const byUuid = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/${challenge.id}/submit`,
      headers: user.headers,
      payload: { idempotencyKey: `uuid-${randomUUID()}`, payload: FLAG },
    });
    expect(byUuid.statusCode).toBe(200);
    const body = byUuid.json() as SubmitFlagResponse;
    expect(body.submission.result).toBe('correct');
    expect(body.submission.challengeId).toBe(challenge.id);

    // uuid 경로로 힌트 구매 (:hintId는 id 기반 유지)
    const hint = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/${challenge.id}/hints/h1/buy`,
      headers: user.headers,
    });
    expect(hint.statusCode).toBe(201);
    expect((hint.json() as { submission: { kind: string } }).submission.kind).toBe(
      'hint_purchase',
    );

    // 존재하지 않는 식별자 — 404
    const missing = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges/no-such-chal/submit`,
      headers: user.headers,
      payload: { idempotencyKey: `nf-${randomUUID()}`, payload: FLAG },
    });
    expect(missing.statusCode).toBe(404);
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