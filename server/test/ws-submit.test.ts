/**
 * WS submit 처리기 테스트 — 멤버십 기반 팀 해석 + ack 페이로드 계약.
 * (createWsSubmitHandler는 index.ts에서 export — HTTP 라우트와 동일 채점 코어)
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWsSubmitHandler } from '../src/index.js';
import type { WsAuthContext } from '../src/realtime/ws.js';
import type { Submission } from '@flagstorm/shared';
import {
  buildTestApp,
  createLiveEvent,
  promoteToOrganizer,
  registerUser,
  type TestContext,
} from './helpers.js';

const FLAG = 'FLAGSTORM{ws-test}';

function wsAuth(userId: string, teamId: string | null = null): WsAuthContext {
  return { userId, teamId, claims: {} };
}

describe('WS submit 핸들러', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  /** 이벤트 + 문제(static 플래그) + 팀 준비 후 핸들러 반환 */
  async function scenario(teamNames = ['WS Team']) {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = `ws-${randomUUID().slice(0, 8)}`;
    await createLiveEvent(ctx.app, user.headers, slug);
    const challenge = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers: user.headers,
      payload: {
        slug: 'ws-chal',
        title: 'WS Challenge',
        description: 'd',
        category: 'web',
        points: 100,
        config: { flag: { type: 'static', value: FLAG } },
      },
    });
    expect(challenge.statusCode).toBe(201);
    const teams = [];
    for (const name of teamNames) {
      const team = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/teams`,
        headers: user.headers,
        payload: { name },
      });
      expect(team.statusCode).toBe(201);
      teams.push(team.json() as { id: string; slug: string });
    }
    return { user, slug, challenge: challenge.json() as { id: string }, teams };
  }

  it('멤버 제출 — ok:true, ack는 Submission 엔티티 (WsAckMessage 계약)', async () => {
    const { user, slug, teams } = await scenario();
    const handler = createWsSubmitHandler(ctx.deps, ctx.options);
    const result = await handler(
      slug,
      'ws-chal',
      { idempotencyKey: `ws-${randomUUID()}`, payload: FLAG },
      wsAuth(user.id),
    );
    expect(result.ok).toBe(true);
    // 전체 SubmitFlagResponse가 아니라 Submission 엔티티여야 한다
    const submission = result.submission as Submission;
    expect(submission.result).toBe('correct');
    expect(submission.kind).toBe('flag');
    expect(submission.teamId).toBe(teams[0].id);
    expect(typeof submission.id).toBe('string');
  });

  it('클라이언트 제어 meta.teamId는 신원으로 쓰이지 않는다', async () => {
    const { user, slug, teams } = await scenario(['Alpha Team', 'Beta Team']);
    const handler = createWsSubmitHandler(ctx.deps, ctx.options);
    const fakeTeamId = randomUUID();
    const result = await handler(
      slug,
      'ws-chal',
      {
        idempotencyKey: `ws-${randomUUID()}`,
        payload: FLAG,
        meta: { teamId: fakeTeamId },
      },
      wsAuth(user.id),
    );
    expect(result.ok).toBe(true);
    const submission = result.submission as Submission;
    // 임의의 meta.teamId가 아니라 멤버십 기반 해석(첫 팀)이 사용된다
    expect(submission.teamId).toBe(teams[0].id);
    expect(submission.teamId).not.toBe(fakeTeamId);
  });

  it('팀 없는 사용자는 forbidden — 팀을 생성하지 않은 사용자', async () => {
    // 이벤트는 존재하지만 사용자 본인에게 팀이 없는 상태 검증
    const owner = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, owner.id);
    const slug = `ws-nb-${randomUUID().slice(0, 8)}`;
    await createLiveEvent(ctx.app, owner.headers, slug);
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers: owner.headers,
      payload: {
        slug: 'ws-chal',
        title: 'WS',
        description: 'd',
        category: 'web',
        points: 100,
        config: { flag: { type: 'static', value: FLAG } },
      },
    });
    // 소유자가아니라 다른 사용자 — 이벤트에 팀 없음
    const stranger = await registerUser(ctx.app);
    const handler = createWsSubmitHandler(ctx.deps, ctx.options);
    const result = await handler(
      slug,
      'ws-chal',
      { idempotencyKey: `ws-${randomUUID()}`, payload: FLAG },
      wsAuth(stranger.id),
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('forbidden');
  });

  it('미존재 이벤트/문제 — ok:false not_found', async () => {
    const user = await registerUser(ctx.app);
    const handler = createWsSubmitHandler(ctx.deps, ctx.options);

    const noEvent = await handler(
      `nope-${randomUUID().slice(0, 8)}`,
      'whatever',
      { idempotencyKey: `ws-${randomUUID()}`, payload: FLAG },
      wsAuth(user.id),
    );
    expect(noEvent.ok).toBe(false);
    expect(noEvent.error?.code).toBe('not_found');

    const { slug } = await scenario();
    const noChallenge = await handler(
      slug,
      `no-such-${randomUUID().slice(0, 6)}`,
      { idempotencyKey: `ws-${randomUUID()}`, payload: FLAG },
      wsAuth(user.id),
    );
    expect(noChallenge.ok).toBe(false);
    expect(noChallenge.error?.code).toBe('not_found');
  });

  it('auth.teamId 클레임이 멤버십 목록에 있으면 우선 해석', async () => {
    const { user, slug, teams } = await scenario(['First Team', 'Second Team']);
    expect(teams).toHaveLength(2);
    const handler = createWsSubmitHandler(ctx.deps, ctx.options);
    const result = await handler(
      slug,
      'ws-chal',
      { idempotencyKey: `ws-${randomUUID()}`, payload: FLAG },
      wsAuth(user.id, teams[1].id),
    );
    expect(result.ok).toBe(true);
    const submission = result.submission as Submission;
    // 두 번째 팀으로 해석되었어야 한다
    expect(submission.teamId).toBe(teams[1].id);
  });

  it('uuid 문제 식별자 — 슬러그와 동일하게 해석', async () => {
    const { user, slug, challenge } = await scenario();
    const handler = createWsSubmitHandler(ctx.deps, ctx.options);
    const result = await handler(
      slug,
      challenge.id,
      { idempotencyKey: `ws-${randomUUID()}`, payload: FLAG },
      wsAuth(user.id),
    );
    expect(result.ok).toBe(true);
    const submission = result.submission as Submission;
    expect(submission.challengeId).toBe(challenge.id);
  });
});