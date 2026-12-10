/**
 * 공지 API 통합 테스트 — 생성(실시간 발행) + 목록 + 권한.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Announcement } from '@flagstorm/shared';
import { auditLog } from '../src/db/schema.js';
import {
  buildTestApp,
  createLiveEvent,
  promoteToOrganizer,
  registerUser,
  type TestContext,
} from './helpers.js';
import { eq } from 'drizzle-orm';

describe('공지 API', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  async function freshEvent(prefix = 'ann'): Promise<{
    slug: string;
    headers: Record<string, string>;
  }> {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = `${prefix}-${randomUUID().slice(0, 8)}`;
    await createLiveEvent(ctx.app, user.headers, slug);
    return { slug, headers: user.headers };
  }

  it('공지 생성 — 실시간 발행 + 감사 로그', async () => {
    const { slug, headers } = await freshEvent();
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/announcements`,
      headers,
      payload: {
        title: '대회 시작',
        body: '모든 참가자께 대회 시작을 안내합니다.',
        priority: 'urgent',
      },
    });
    expect(res.statusCode).toBe(201);
    const announcement = res.json() as Announcement;
    expect(announcement.title).toBe('대회 시작');
    expect(announcement.priority).toBe('urgent');
    expect(announcement.publishedAt).not.toBeNull();
    expect(announcement.publishedAt).toMatch(/^\d{4}-/);

    // Stream C 퍼블리셔 호출 확인
    expect(ctx.publisher.announcements).toHaveLength(1);
    expect(ctx.publisher.announcements[0].eventSlug).toBe(slug);
    expect(ctx.publisher.announcements[0].announcement.id).toBe(announcement.id);

    // 감사 로그
    const auditRows = await ctx.db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.action, 'announcement.published'));
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
  });

  it('공지 생성 — 기본 우선순위 info', async () => {
    const { slug, headers } = await freshEvent('ann2');
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/announcements`,
      headers,
      payload: { title: '기본 공지', body: '본문' },
    });
    expect(res.statusCode).toBe(201);
    expect((res.json() as Announcement).priority).toBe('info');
  });

  it('공지 목록 — 최신순', async () => {
    const { slug, headers } = await freshEvent('ann3');
    for (const title of ['첫 공지', '둘째 공지', '셋째 공지']) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/announcements`,
        headers,
        payload: { title, body: '본문' },
      });
      expect(res.statusCode).toBe(201);
    }
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/announcements`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { announcements: Announcement[] };
    expect(body.announcements).toHaveLength(3);
    // 최신순 (마지막 생성이 먼저)
    expect(body.announcements[0].title).toBe('셋째 공지');
    expect(body.announcements[2].title).toBe('첫 공지');
  });

  it('검증 — 제목/본문 필수', async () => {
    const { slug, headers } = await freshEvent('ann4');
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/announcements`,
      headers,
      payload: { title: '', body: '' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('권한 — 이벤트 생성자가 아닌 사용자 403, 미인증 401', async () => {
    const { slug } = await freshEvent('ann5');
    const outsider = await registerUser(ctx.app);
    const forbidden = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/announcements`,
      headers: outsider.headers,
      payload: { title: 'T', body: 'B' },
    });
    expect(forbidden.statusCode).toBe(403);

    const unauth = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/announcements`,
      payload: { title: 'T', body: 'B' },
    });
    expect(unauth.statusCode).toBe(401);
  });

  it('미존재 이벤트 — 404', async () => {
    const user = await registerUser(ctx.app);
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/no-such-event/announcements`,
      headers: user.headers,
    });
    expect(res.statusCode).toBe(404);
  });
});