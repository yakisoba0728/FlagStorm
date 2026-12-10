/**
 * 이벤트 API 통합 테스트 — 생성/기본값 병합/상태 머신/권한/리더보드 위임/export.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import type { Event, EventStatus, LeaderboardResponse } from '@flagstorm/shared';
import { auditLog, users } from '../src/db/schema.js';
import {
  buildTestApp,
  promoteToOrganizer,
  registerUser,
  type TestContext,
} from './helpers.js';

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

  it('공개 읽기 — 비로그인 목록/상세/리더보드/공지, 쓰기는 인증 필요', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = eventSlug('public');
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Public Read', modes: ['jeopardy'] },
    });
    expect(created.statusCode).toBe(201);
    const createdEvent = created.json() as Event;

    // M1 gap: 새 이벤트는 기본 published — 비라이터(비로그인)에게 즉시 노출
    const anonDetail = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}`,
    });
    expect(anonDetail.statusCode).toBe(200);

    // 상태 전이 유지 — published→published는 no-op 200 (작성자는 그대로 관전 가능)
    const publish = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: user.headers,
      payload: { status: 'published' },
    });
    expect(publish.statusCode).toBe(200);

    // 비로그인 읽기 — 모두 200 (관전 모드)
    const list = await ctx.app.inject({ method: 'GET', url: '/api/events' });
    expect(list.statusCode).toBe(200);
    const listBody = list.json() as { events: Array<{ slug: string }> };
    expect(listBody.events.map((e) => e.slug)).toContain(slug);

    const detail = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}`,
    });
    expect(detail.statusCode).toBe(200);
    expect((detail.json() as Event).slug).toBe(slug);

    // 리더보드 — 비인증이면 myTeam null
    const lb = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/leaderboard`,
    });
    expect(lb.statusCode).toBe(200);
    const lbBody = lb.json() as LeaderboardResponse;
    expect(lbBody.myTeam).toBeNull();
    expect(lbBody.eventId).toBe(createdEvent.id);

    const ann = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/announcements`,
    });
    expect(ann.statusCode).toBe(200);

    // 쓰기는 여전히 인증 필요 — 401
    const write = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      payload: { slug: `${slug}-x`, name: 'X', modes: ['jeopardy'] },
    });
    expect(write.statusCode).toBe(401);
  });

  it('비로그인 목록 — 공개 상태만 노출(draft/archived 숨김) + 축소된 공개 형태', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const draftSlug = eventSlug('pub-draft');
    const liveSlug = eventSlug('pub-live');
    for (const s of [draftSlug, liveSlug]) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/events',
        headers: user.headers,
        payload: { slug: s, name: s, modes: ['jeopardy'] },
      });
      expect(res.statusCode).toBe(201);
    }
    // 생성 기본값은 published — draft 숨김 검증을 위해 하나를 명시적으로 draft로
    const toDraft = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${draftSlug}`,
      headers: user.headers,
      payload: { status: 'draft' },
    });
    expect(toDraft.statusCode).toBe(200);
    expect((toDraft.json() as Event).status).toBe('draft');

    // 비로그인 목록 — published만 노출, draft는 숨김
    const anon = await ctx.app.inject({ method: 'GET', url: '/api/events' });
    expect(anon.statusCode).toBe(200);
    const events = (anon.json() as { events: Array<Record<string, unknown>> }).events;
    const slugs = events.map((e) => e.slug);
    expect(slugs).toContain(liveSlug);
    expect(slugs).not.toContain(draftSlug);

    // 공개 형태 — 공개 필드만, 내부 필드 제외
    const anonEvent = events.find((e) => e.slug === liveSlug)!;
    for (const field of [
      'id',
      'slug',
      'name',
      'description',
      'status',
      'modes',
      'startsAt',
      'endsAt',
      'defaultLocale',
    ]) {
      expect(anonEvent).toHaveProperty(field);
    }
    for (const hidden of ['scoringRules', 'createdBy', 'eventDomain', 'config']) {
      expect(anonEvent).not.toHaveProperty(hidden);
    }

    // 비로그인 + status=draft 필터 — draft 누수 없음 (공개 상태와 교집합 → 빈 결과)
    const draftFilter = await ctx.app.inject({
      method: 'GET',
      url: '/api/events?status=draft',
    });
    expect(draftFilter.statusCode).toBe(200);
    expect((draftFilter.json() as { events: unknown[] }).events).toEqual([]);
  });

  it('이벤트 상세 — 비라이터 축소 공개 형태, 작성자(생성자)는 전체 형태', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = eventSlug('detail');
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: {
        slug,
        name: 'Detail Shapes',
        modes: ['jeopardy'],
        description: 'shape test',
        eventDomain: 'ctf.example.com',
      },
    });
    expect(created.statusCode).toBe(201);

    // 작성자(생성자) — 전체 형태 (내부 필드 포함)
    const asWriter = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}`,
      headers: user.headers,
    });
    expect(asWriter.statusCode).toBe(200);
    const writerBody = asWriter.json() as Record<string, unknown>;
    for (const field of [
      'scoringRules',
      'createdBy',
      'eventDomain',
      'config',
      'createdAt',
      'updatedAt',
    ]) {
      expect(writerBody).toHaveProperty(field);
    }
    expect(writerBody.createdBy).toBe(user.id);
    expect(writerBody.eventDomain).toBe('ctf.example.com');

    // 비로그인 — M1 gap: 새 이벤트는 기본 published이므로 즉시 200 (공개 형태)
    const anon = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}`,
    });
    expect(anon.statusCode).toBe(200);
    const anonBody = anon.json() as Record<string, unknown>;
    expect(anonBody).toMatchObject({
      slug,
      status: 'published',
      defaultLocale: 'ko',
    });
    for (const field of [
      'id',
      'slug',
      'name',
      'description',
      'status',
      'modes',
      'startsAt',
      'endsAt',
      'defaultLocale',
    ]) {
      expect(anonBody).toHaveProperty(field);
    }
    for (const hidden of [
      'scoringRules',
      'createdBy',
      'eventDomain',
      'config',
      'createdAt',
      'updatedAt',
    ]) {
      expect(anonBody).not.toHaveProperty(hidden);
    }
  });

  it('organizer는 비생성자 이벤트도 전체 형태로 조회한다', async () => {
    const creator = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, creator.id);
    const slug = eventSlug('org');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: creator.headers,
      payload: { slug, name: 'Organizer View', modes: ['jeopardy'] },
    });

    // organizer 승격 (register 기본값은 player — DB에서 역할 변경)
    const organizer = await registerUser(ctx.app);
    await ctx.db
      .update(users)
      .set({ role: 'organizer' })
      .where(eq(users.id, organizer.id));

    // organizer(라이터) — draft 이벤트도 200 + 전체 형태
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}`,
      headers: organizer.headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    for (const field of ['scoringRules', 'createdBy', 'eventDomain', 'config']) {
      expect(body).toHaveProperty(field);
    }
    expect(body.createdBy).toBe(creator.id);

    // 비로그인 — M1 gap: 기본 published 이벤트는 200 (관전 모드, 축소 공개 형태)
    const anon = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}`,
    });
    expect(anon.statusCode).toBe(200);
  });

  it('이벤트 생성 — 기본 설정 병합(mergeEventConfig) + 상태 published (M1 gap)', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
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
    // M1 gap: 생성 기본 상태는 published — 참가자에게 즉시 노출
    expect(event.status).toBe('published');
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

  it('M1 gap: 새 이벤트는 참가자에게 즉시 노출 — 목록/상세/문제/리더보드 (게이트 없이)', async () => {
    const organizer = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, organizer.id);
    const slug = eventSlug('m1vis');
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: organizer.headers,
      payload: { slug, name: 'M1 Visibility', modes: ['jeopardy'] },
    });
    expect(created.statusCode).toBe(201);
    const createdEvent = created.json() as Event;
    expect(createdEvent.status).toBe('published');

    // 참가자(비생성자 일반 사용자) — publish 게이트 없이 즉시 조회 가능
    const participant = await registerUser(ctx.app);
    const list = await ctx.app.inject({
      method: 'GET',
      url: '/api/events',
      headers: participant.headers,
    });
    expect(list.statusCode).toBe(200);
    expect(
      (list.json() as { events: Array<{ slug: string }> }).events.map((e) => e.slug),
    ).toContain(slug);

    const detail = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}`,
      headers: participant.headers,
    });
    expect(detail.statusCode).toBe(200);
    expect((detail.json() as Event).status).toBe('published');

    // 문제 — organizer가 published 문제를 생성하면 참가자 목록에 즉시 노출
    const ch = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers: organizer.headers,
      payload: {
        slug: 'm1-challenge',
        title: 'M1 Challenge',
        description: 'd',
        category: 'web',
        points: 100,
        status: 'published',
      },
    });
    expect(ch.statusCode).toBe(201);
    const chList = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges`,
      headers: participant.headers,
    });
    expect(chList.statusCode).toBe(200);
    expect(
      (chList.json() as { challenges: Array<{ slug: string }> }).challenges.map(
        (c) => c.slug,
      ),
    ).toContain('m1-challenge');

    // 리더보드 — 빈 404가 아니라 200 (팀 없으면 빈 entries, M1 gap 수정으로
    // 팀 생성 시 0점 항목 노출 — 리더보드 서비스 테스트 참조)
    const lb = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/leaderboard`,
      headers: participant.headers,
    });
    expect(lb.statusCode).toBe(200);
    const lbBody = lb.json() as LeaderboardResponse;
    expect(lbBody.eventId).toBe(createdEvent.id);
  });

  it('이벤트 생성 — 부분 설정은 기본값과 병합된다', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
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
    await promoteToOrganizer(ctx.db, user.id);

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

  it('이벤트 생성 권한 — organizer/admin 전용, 미인증 401 (보안 라운드2 F4)', async () => {
    // player — 403 (역할 게이트)
    const player = await registerUser(ctx.app);
    const forbidden = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: player.headers,
      payload: { slug: eventSlug('gate'), name: 'Gated', modes: ['jeopardy'] },
    });
    expect(forbidden.statusCode).toBe(403);

    // 미인증 — 401
    const unauth = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      payload: { slug: eventSlug('gate-anon'), name: 'Anon', modes: ['jeopardy'] },
    });
    expect(unauth.statusCode).toBe(401);

    // organizer 승격 후 — 201 + 기본 published
    await promoteToOrganizer(ctx.db, player.id);
    const ok = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: player.headers,
      payload: { slug: eventSlug('gate'), name: 'Gated', modes: ['jeopardy'] },
    });
    expect(ok.statusCode).toBe(201);
    expect((ok.json() as Event).status).toBe('published');
  });

  it('목록 조회 — 상태 필터', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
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
    await promoteToOrganizer(ctx.db, user.id);
    const slug = eventSlug('sm');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'State Machine', modes: ['jeopardy'] },
    });

    // 유효 전이 체인: (기본 published) → live → scoring → finished → archived
    // — 첫 'published'는 동일 상태 no-op 200, 이후 전이는 실제 전이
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

    // 무효 전이: draft → finished (건너뛰기) — 기본 published에서 먼저 draft로
    const slug2 = eventSlug('sm2');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug: slug2, name: 'Invalid Transition', modes: ['jeopardy'] },
    });
    const toDraft2 = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug2}`,
      headers: user.headers,
      payload: { status: 'draft' },
    });
    expect(toDraft2.statusCode).toBe(200);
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

  it('PATCH config — 중첩 부분 병합 (기존 값 보존)', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = eventSlug('merge');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: {
        slug,
        name: 'Merge Test',
        modes: ['jeopardy'],
        config: {
          jeopardy: {
            flagNormalization: { trim: false, caseInsensitive: true },
            firstBloodBonus: 75,
          },
          rateLimits: { submissionsPerMinPerTeam: 45 },
        },
      },
    });

    // 부분 패치: jeopardy.firstBloodBonus만 변경
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: user.headers,
      payload: { config: { jeopardy: { firstBloodBonus: 100 } } },
    });
    expect(res.statusCode).toBe(200);
    const event = res.json() as Event;
    // 변경된 필드
    expect(event.config.jeopardy?.firstBloodBonus).toBe(100);
    // 중첩 보존 — shallow spread였다면 기본값으로 되돌아갔을 값
    expect(event.config.jeopardy?.flagNormalization).toEqual({
      trim: false,
      caseInsensitive: true,
    });
    // 다른 섹션 보존
    expect(event.config.rateLimits.submissionsPerMinPerTeam).toBe(45);
  });

  it('onEventWentLive 훅 — live/scoring 전이 시에만 호출', async () => {
    const seen: string[] = [];
    const hookCtx = await buildTestApp({
      onEventWentLive: (eventId) => {
        seen.push(eventId);
      },
    });
    try {
      const user = await registerUser(hookCtx.app);
      await promoteToOrganizer(hookCtx.db, user.id);
      const slug = eventSlug('hook');
      const created = await hookCtx.app.inject({
        method: 'POST',
        url: '/api/events',
        headers: user.headers,
        payload: { slug, name: 'Hook Test', modes: ['jeopardy'] },
      });
      const event = created.json() as Event;
      // draft — 훅 미호출
      expect(seen).toHaveLength(0);

      await hookCtx.app.inject({
        method: 'PATCH',
        url: `/api/events/${slug}/status`,
        headers: user.headers,
        payload: { status: 'published' },
      });
      // published — 훅 미호출
      expect(seen).toHaveLength(0);

      await hookCtx.app.inject({
        method: 'PATCH',
        url: `/api/events/${slug}/status`,
        headers: user.headers,
        payload: { status: 'live' },
      });
      // live — 훅 호출
      expect(seen).toEqual([event.id]);

      await hookCtx.app.inject({
        method: 'PATCH',
        url: `/api/events/${slug}`,
        headers: user.headers,
        payload: { status: 'scoring' },
      });
      // scoring — 훅 재호출 (메인 PATCH 라우트도 훅 보유)
      expect(seen).toEqual([event.id, event.id]);
    } finally {
      await hookCtx.close();
    }
  });

  it('수정 권한 — 생성자 외 일반 사용자(player)는 403', async () => {
    const creator = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, creator.id);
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
    await promoteToOrganizer(ctx.db, user.id);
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
    await promoteToOrganizer(ctx.db, user.id);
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
    await promoteToOrganizer(ctx.db, user.id);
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

  it('PATCH /events/:slug/status — 전용 상태 전이 라우트 (Stream D 계약)', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = eventSlug('status');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Status Route', modes: ['jeopardy'] },
    });

    // 생성 기본값은 published — 실제 전이 검증을 위해 먼저 draft로 내린다
    const toDraft = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/status`,
      headers: user.headers,
      payload: { status: 'draft' },
    });
    expect(toDraft.statusCode).toBe(200);

    // 유효 전이: draft → published
    const ok = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/status`,
      headers: user.headers,
      payload: { status: 'published' },
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as Event).status).toBe('published');

    // 무효 전이: published → finished (허용: live, draft, archived)
    const invalid = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/status`,
      headers: user.headers,
      payload: { status: 'finished' },
    });
    expect(invalid.statusCode).toBe(409);

    // 동일 상태 — no-op 200
    const same = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/status`,
      headers: user.headers,
      payload: { status: 'published' },
    });
    expect(same.statusCode).toBe(200);

    // 잘못된 본문 — 400
    const badBody = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/status`,
      headers: user.headers,
      payload: { status: 'not-a-status' },
    });
    expect(badBody.statusCode).toBe(400);

    // 감사 로그에 상태 전이 기록
    const audits = await ctx.db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.action, 'event.status_change'));
    expect(audits.length).toBeGreaterThanOrEqual(1);
  });

  it('scoringRules DSL 검증 — 유효 규칙 200, 잘못된 규칙 400', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = eventSlug('rules');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Rules Test', modes: ['jeopardy'] },
    });

    const validRules = [
      {
        id: 'r1',
        name: 'Web 카테고리 보너스',
        enabled: true,
        trigger: 'flag_submitted',
        conditions: [
          { field: 'category', op: 'eq', value: 'web' },
          { field: 'points', op: 'gte', value: 100 },
          { field: 'timeWindow', op: 'within', value: { startMin: 0, endMin: 60 } },
        ],
        effects: [
          { type: 'add_points', points: 25 },
          { type: 'multiply', factor: 1.5, applyTo: 'submission' },
          { type: 'set_bonus', bonus: 'early_bird', points: 10 },
          { type: 'decay_apply', decay: { type: 'linear', params: { pointsPerHour: 5 } } },
          { type: 'notify', channel: 'feed', message: '보너스!' },
        ],
        version: 1,
      },
    ];
    const ok = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: user.headers,
      payload: { scoringRules: validRules },
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as Event).scoringRules).toHaveLength(1);

    // 잘못된 규칙: 알 수 없는 condition field + 범위 밖 factor (0.01 < 0.1)
    const invalid = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}`,
      headers: user.headers,
      payload: {
        scoringRules: [
          {
            id: 'r2',
            name: 'Bad Rule',
            enabled: true,
            trigger: 'flag_submitted',
            conditions: [{ field: 'universe', op: 'eq', value: 'x' }],
            effects: [{ type: 'multiply', factor: 0.01, applyTo: 'submission' }],
            version: 1,
          },
        ],
      },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it('export — organizer/admin 전용 (PII), 전체 이벤트 JSON (FR-P3)', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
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

    // 일반 참가자(player) — PII(이메일) 포함 export → 403
    const player = await registerUser(ctx.app);
    const forbidden = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/export`,
      headers: player.headers,
    });
    expect(forbidden.statusCode).toBe(403);

    // organizer(승격된 user) — 200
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

  it('attackEvidenceRegex ReDoS 가드 (security M-2) — 중첩 수량사 패턴은 400, 유효 패턴은 201', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);

    // ReDoS 위험 패턴 (중첩 수량사) → 400
    const redos = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: {
        slug: eventSlug('redos'),
        name: 'ReDoS Guard',
        modes: ['attack_defense'],
        config: {
          attackDefense: { attackEvidenceRegex: '(a+)+$' },
        },
      },
    });
    expect(redos.statusCode).toBe(400);

    // 유효하고 ReDoS 위험 없는 패턴 → 201 + 설정 보존
    const okSlug = eventSlug('evid');
    const ok = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: {
        slug: okSlug,
        name: 'Evidence Regex',
        modes: ['attack_defense'],
        config: {
          attackDefense: { attackEvidenceRegex: '^FLAGSTORM\\{.+\\}$' },
          jeopardy: { hintRefundPolicy: 'full' },
        },
      },
    });
    expect(ok.statusCode).toBe(201);
    const created = ok.json() as Event;
    expect(created.config.attackDefense?.attackEvidenceRegex).toBe(
      '^FLAGSTORM\\{.+\\}$',
    );
    // FR-J10/A11 신규 설정 필드 보존 확인
    expect(created.config.jeopardy?.hintRefundPolicy).toBe('full');

    // 알 수 없는 ownServiceFlagPolicy 값 → 400 (열거형 강제)
    const badPolicy = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: {
        slug: eventSlug('policy'),
        name: 'Bad Policy',
        modes: ['attack_defense'],
        config: {
          attackDefense: { ownServiceFlagPolicy: 'full_points' },
        },
      },
    });
    expect(badPolicy.statusCode).toBe(400);
  });

  it('M4 — draft 이벤트 서브리지소트 GET은 비라이터에게 404, 라이터는 200', async () => {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = eventSlug('draftsub');
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug, name: 'Draft Sub Resources', modes: ['jeopardy'] },
    });
    expect(created.statusCode).toBe(201);
    // published → draft 전이 (서브리지소트가 존재하지 않는 시나리오 재현용)
    const patched = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/status`,
      headers: user.headers,
      payload: { status: 'draft' },
    });
    expect(patched.statusCode).toBe(200);

    // 비라이터(비로그인) — 공개 읽기 서브리지소트는 404 (draft 존재 숨김),
    // 인증 필수 라우트(teams/stats)는 401 (게이트 순서: 인증 → draft 검사)
    for (const path of [
      `/api/events/${slug}/challenges`,
      `/api/events/${slug}/announcements`,
      `/api/events/${slug}/services`,
      `/api/events/${slug}/hills`,
      `/api/events/${slug}/phases`,
    ]) {
      const res = await ctx.app.inject({ method: 'GET', url: path });
      expect(res.statusCode, path).toBe(404);
    }
    for (const path of [
      `/api/events/${slug}/teams`,
      `/api/events/${slug}/stats`,
    ]) {
      const res = await ctx.app.inject({ method: 'GET', url: path });
      expect(res.statusCode, path).toBe(401);
    }

    // 인증된 비라이터(일반 사용자) — 모든 서브리지소트 GET 404 (draft 게이트)
    const player = await registerUser(ctx.app);
    for (const path of [
      `/api/events/${slug}/challenges`,
      `/api/events/${slug}/teams`,
      `/api/events/${slug}/announcements`,
      `/api/events/${slug}/services`,
      `/api/events/${slug}/hills`,
      `/api/events/${slug}/phases`,
      `/api/events/${slug}/stats`,
    ]) {
      const res = await ctx.app.inject({
        method: 'GET',
        url: path,
        headers: player.headers,
      });
      expect(res.statusCode, path).toBe(404);
    }

    // 라이터(생성자) — 200
    for (const path of [
      `/api/events/${slug}/challenges`,
      `/api/events/${slug}/teams`,
      `/api/events/${slug}/hills`,
      `/api/events/${slug}/stats`,
    ]) {
      const res = await ctx.app.inject({
        method: 'GET',
        url: path,
        headers: user.headers,
      });
      expect(res.statusCode, path).toBe(200);
    }
  });

  it('오류 본문 계약 (review-contracts) — code 필드 (404/400)', async () => {
    const missing = await ctx.app.inject({
      method: 'GET',
      url: '/api/events/definitely-missing-xyz',
    });
    expect(missing.statusCode).toBe(404);
    const missingBody = missing.json() as { code?: string; message?: string };
    expect(missingBody.code).toBe('not_found');
    expect(missingBody.message).toBeTruthy();

    // 400 (잘못된 슬러그) — code=bad_request
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: user.headers,
      payload: { slug: 'INVALID SLUG!', name: 'X', modes: ['jeopardy'] },
    });
    expect(bad.statusCode).toBe(400);
    const badBody = bad.json() as { code?: string };
    expect(badBody.code).toBe('bad_request');
  });
});