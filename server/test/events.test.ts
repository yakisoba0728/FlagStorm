/**
 * 이벤트 API 통합 테스트 — 생성/기본값 병합/상태 머신/권한/리더보드 위임/export.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import type { Event, EventStatus, LeaderboardResponse } from '@flagstorm/shared';
import { auditLog, users } from '../src/db/schema.js';
import { buildTestApp, registerUser, type TestContext } from './helpers.js';

describe('이벤트 API', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  function eventSlug(prefix = 'evt'): string {
    return `${prefix}-${randomUUID().slice(0, 8)}`;
  }

  it('미인증 접근 — 401', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/events' });
    expect(res.statusCode).toBe(401);
  });

  it('이벤트 생성 — 기본 설정 병합(mergeEventConfig) + 상태 draft', async () => {
    const user = await registerUser(ctx.app);
    const slug = eventSlug();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: {
        slug,
        name: 'Test CTF 2026',
        modes: ['jeopardy'],
        description: '첫 테스트 대회',
      },
    });
    expect(res.statusCode).toBe(201);
    const event = res.json() as Event;
    expect(event.slug).toBe(slug);
    expect(event.status).toBe('draft');
    expect(event.modes).toEqual(['jeopardy']);
    expect(event.createdBy).toBe(user.id);
    // mergeEventConfig 기본값 적용 확인
    expect(event.config.rateLimits.submissionsPerMinPerTeam).toBe(60);
    expect(event.config.jeopardy?.flagNormalization).toEqual({
      trim: true,
      caseInsensitive: false,
    });
    expect(event.config.teamPlay).toBe('team');
    expect(event.defaultLocale).toBe('ko');
  });

  it('이벤트 생성 — 부분 설정은 기본값과 병합된다', async () => {
    const user = await registerUser(ctx.app);
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: {
        slug: eventSlug('cfg'),
        name: 'Config Merge Test',
        modes: ['jeopardy', 'koth'],
        config: {
          rateLimits: { submissionsPerMinPerTeam: 30 },
          jeopardy: { firstBloodBonus: 75 },
        },
      },
    });
    expect(res.statusCode).toBe(201);
    const event = res.json() as Event;
    expect(event.config.rateLimits.submissionsPerMinPerTeam).toBe(30);
    expect(event.config.jeopardy?.firstBloodBonus).toBe(75);
    // 병합으로 다른 기본값 보존
    expect(event.config.jeopardy?.flagNormalization).toEqual({
      trim: true,
      caseInsensitive: false,
    });
    expect(event.config.koth?.holdRatePerSec).toBe(1);
  });

  it('이벤트 생성 검증 — 슬러그 정규식/모드/중복', async () => {
    const user = await registerUser(ctx.app);

    for (const badSlug of ['ab', 'Has_Underscore', 'x'.repeat(41), '', 'dash-es-too-long-' + 'x'.repeat(40)]) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/events',
        headers: user.headers,
        payload: { slug: badSlug, name: 'X', modes: ['jeopardy'] },
      });
      expect(res.statusCode, `slug=${badSlug}`).toBe(400);
    }

    const badMode = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug: eventSlug('mode'), name: 'X', modes: ['battle_royale'] },
    });
    expect(badMode.statusCode).toBe(400);

    const slug = eventSlug('dupe');
    const first = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'First', modes: ['jeopardy'] },
    });
    expect(first.statusCode).toBe(201);
    const dupe = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Second', modes: ['jeopardy'] },
    });
    expect(dupe.statusCode).toBe(409);
  });

  it('목록 조회 — 상태 필터', async () => {
    const user = await registerUser(ctx.app);
    const slugA = eventSlug('list-a');
    const slugB = eventSlug('list-b');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug: slugA, name: 'A', modes: ['jeopardy'] },
    });
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug: slugB, name: 'B', modes: ['jeopardy'] },
    });
    await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slugB}`,
      headers: user.headers,
      payload: { status: 'published' },
    });

    const all = await ctx.app.inject({
      method: 'GET',
      url: '/api/events',
      headers: user.headers,
    });
    expect(all.statusCode).toBe(200);
    const allBody = all.json() as { events: Event[] };
    expect(allBody.events.length).toBeGreaterThanOrEqual(2);

    const published = await ctx.app.inject({
      method: 'GET',
      url: '/api/events?status=published',
      headers: user.headers,
    });
    expect(published.statusCode).toBe(200);
    const pubBody = published.json() as { events: Event[] };
    expect(pubBody.events.every((e) => e.status === 'published')).toBe(true);
    expect(pubBody.events.map((e) => e.slug)).toContain(slugB);
  });

  it('상태 머신 — 유효 전이는 200, 무효 전이는 409 + 감사 로그', async () => {
    const user = await registerUser(ctx.app);
    const slug = eventSlug('sm');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'State Machine', modes: ['jeopardy'] },
    });

    // 유효 전이 체인: draft → published → live → scoring → finished → archived
    const chain: EventStatus[] = ['published', 'live', 'scoring', 'finished', 'archived'];
    for (const status of chain) {
      const res = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/events/${slug}`,
        headers: user.headers,
        payload: { status },
      });
      expect(res.statusCode, `→ ${status}`).toBe(200);
      expect((res.json() as Event).status).toBe(status);
    }

    // archived는 종단 상태 — 어떤 전이도 409
    const fromArchived = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: user.headers,
      payload: { status: 'draft' },
    });
    expect(fromArchived.statusCode).toBe(409);

    // 무효 전이: draft → finished (건너뛰기)
    const slug2 = eventSlug('sm2');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug: slug2, name: 'Invalid Transition', modes: ['jeopardy'] },
    });
    const invalid = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug2}`,
      headers: user.headers,
      payload: { status: 'finished' },
    });
    expect(invalid.statusCode).toBe(409);
    const invalidBody = invalid.json() as { message: string };
    expect(invalidBody.message).toMatch(/draft -> finished/);

    // 감사 로그에 상태 전이 기록
    const [created] = await ctx.db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(eq(auditLog.action, 'event.created'))
      .orderBy(desc(auditLog.id))
      .limit(50);
    expect(created).toBeDefined();
    const statusChanges = await ctx.db
      .select({ action: auditLog.action, after: auditLog.after })
      .from(auditLog)
      .where(eq(auditLog.action, 'event.status_change'));
    expect(statusChanges.length).toBeGreaterThanOrEqual(5);
  });

  it('수정 권한 — 생성자 외 일반 사용자(player)는 403', async () => {
    const creator = await registerUser(ctx.app);
    const slug = eventSlug('perm');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: creator.headers,
      payload: { slug, name: 'Permission Test', modes: ['jeopardy'] },
    });
    const outsider = await registerUser(ctx.app);
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: outsider.headers,
      payload: { name: 'Hijacked' },
    });
    expect(res.statusCode).toBe(403);

    // organizer 역할은 허용 — register는 기본 player이므로 DB에서 역할 승격
    // (인증 훅이 매 요청 DB 조회로 최신 역할을 반영)
    const organizer = await registerUser(ctx.app);
    await ctx.db
      .update(users)
      .set({ role: 'organizer' })
      .where(eq(users.id, organizer.id));
    const ok = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: organizer.headers,
      payload: { name: 'Organizer Rename' },
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as Event).name).toBe('Organizer Rename');
  });

  it('수정 — 필드 업데이트 + 감사 로그(event.updated)', async () => {
    const user = await registerUser(ctx.app);
    const slug = eventSlug('upd');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Before', modes: ['jeopardy'] },
    });
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: user.headers,
      payload: {
        name: 'After',
        description: 'updated description',
        startsAt: '2026-06-01T09:00:00Z',
        endsAt: '2026-06-02T18:00:00Z',
      },
    });
    expect(res.statusCode).toBe(200);
    const event = res.json() as Event;
    expect(event.name).toBe('After');
    expect(event.description).toBe('updated description');
    expect(event.startsAt).toBe('2026-06-01T09:00:00.000Z');
    expect(event.endsAt).toBe('2026-06-02T18:00:00.000Z');

    const updates = await ctx.db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        // 이 이벤트의 updated 엔트리 (action + after.name)
        eq(auditLog.action, 'event.updated'),
      );
    expect(updates.length).toBeGreaterThanOrEqual(1);
  });

  it('조회 — 상세 200, 미존재 404', async () => {
    const user = await registerUser(ctx.app);
    const slug = eventSlug('get');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Get Test', modes: ['jeopardy'] },
    });
    const ok = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}`,
      headers: user.headers,
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as Event).slug).toBe(slug);

    const missing = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${eventSlug('nope')}`,
      headers: user.headers,
    });
    expect(missing.statusCode).toBe(404);
  });

  it('리더보드 — Stream C 서비스에 위임 (myTeam 포함)', async () => {
    const user = await registerUser(ctx.app);
    const slug = eventSlug('lb');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Leaderboard Test', modes: ['jeopardy'] },
    });
    // 팀 생성 (사용자가 멤버가 되게)
    const team = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams`,
      headers: user.headers,
      payload: { name: 'Alpha Team' },
    });
    expect(team.statusCode).toBe(201);
    const teamBody = team.json() as { id: string; slug: string; name: string };

    ctx.leaderboard.presetEntries(slug, [
      {
        rank: 1,
        teamId: teamBody.id,
        teamSlug: teamBody.slug,
        teamName: teamBody.name,
        total: 250,
        breakdown: { jeopardy: 250, attack: 0, defense: 0, koth: 0, bonus: 0, penalty: 0 },
      },
    ]);

    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/leaderboard`,
      headers: user.headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as LeaderboardResponse;
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0].total).toBe(250);
    expect(body.myTeam?.teamId).toBe(teamBody.id);
  });

  it('export — 전체 이벤트 JSON (FR-P3)', async () => {
    const user = await registerUser(ctx.app);
    const slug = eventSlug('exp');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Export Test', modes: ['jeopardy', 'koth'] },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams`,
      headers: user.headers,
      payload: { name: 'Export Team' },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers: user.headers,
      payload: {
        slug: 'exp-challenge',
        title: 'Export Challenge',
        description: 'desc',
        category: 'web',
        points: 150,
      },
    });

    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/export`,
      headers: user.headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      schemaVersion: number;
      exportedAt: string;
      event: Event;
      challenges: unknown[];
      teams: Array<{ slug: string; members: Array<{ user: { displayName: string } }> }>;
      scoringEvents: unknown[];
      submissions: unknown[];
      services: unknown[];
      hills: unknown[];
    };
    expect(body.schemaVersion).toBe(1);
    expect(body.exportedAt).toMatch(/^\d{4}-/);
    expect(body.event.slug).toBe(slug);
    expect(body.challenges).toHaveLength(1);
    expect(body.teams).toHaveLength(1);
    expect(body.teams[0].members[0].user.displayName).toBe('Test User');
    expect(Array.isArray(body.scoringEvents)).toBe(true);
    expect(Array.isArray(body.submissions)).toBe(true);
    expect(Array.isArray(body.services)).toBe(true);
    expect(Array.isArray(body.hills)).toBe(true);
  });
});