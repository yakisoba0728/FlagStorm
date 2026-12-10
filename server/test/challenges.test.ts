/**
 * 문제 API 통합 테스트 — CRUD + 기본 config 채움 + 목록 파생 필드.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Challenge } from '@flagstorm/shared';
import { buildTestApp, createLiveEvent, registerUser, type TestContext } from './helpers.js';

describe('문제 API', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  async function freshEvent(prefix = 'chal'): Promise<{
    slug: string;
    headers: Record<string, string>;
  }> {
    const user = await registerUser(ctx.app);
    const slug = `${prefix}-${randomUUID().slice(0, 8)}`;
    await createLiveEvent(ctx.app, user.headers, slug);
    return { slug, headers: user.headers };
  }

  it('생성 — 기본 config 채움 (static 플래그, 빈 힌트, 즉시 잠금 해제)', async () => {
    const { slug, headers } = await freshEvent();
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'simple-web',
        title: 'Simple Web',
        description: 'A simple web challenge',
        category: 'web',
        points: 100,
      },
    });
    expect(res.statusCode).toBe(201);
    const challenge = res.json() as Challenge;
    expect(challenge.slug).toBe('simple-web');
    expect(challenge.status).toBe('draft');
    expect(challenge.points).toBe(100);
    // 기본 config
    expect(challenge.config.flag).toEqual({ type: 'static' });
    expect(challenge.config.hints).toEqual([]);
    expect(challenge.config.unlock).toEqual({ type: 'immediate' });
  });

  it('생성 검증 — points > 0, 슬러그 정규식', async () => {
    const { slug, headers } = await freshEvent('chalval');
    for (const points of [0, -50, 1.5]) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges`,
        headers,
        payload: {
          slug: `chal-${points}`.replace('.', '-'),
          title: 'T',
          description: 'D',
          category: 'misc',
          points,
        },
      });
      expect(res.statusCode, `points=${points}`).toBe(400);
    }
    const badSlug = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'Bad Slug!',
        title: 'T',
        description: 'D',
        category: 'misc',
        points: 100,
      },
    });
    expect(badSlug.statusCode).toBe(400);
  });

  it('생성 — 커스텀 config/bundle 저장', async () => {
    const { slug, headers } = await freshEvent('chalcfg');
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'regex-chal',
        title: 'Regex Challenge',
        description: 'desc',
        category: 'crypto',
        points: 200,
        status: 'published',
        config: {
          flag: { type: 'regex', pattern: '^flag\\{[A-Z0-9]+\\}$' },
          hints: [
            { id: 'h1', text: '첫 번째 힌트', cost: 10 },
            { id: 'h2', text: '두 번째 힌트', cost: 20, revealAt: { type: 'manual' } },
          ],
          firstBloodBonus: 50,
          unlock: { type: 'time', params: { at: '2026-06-01T00:00:00Z' } },
        },
        bundle: {
          files: [{ path: 'index.html', content: '<html></html>', sizeBytes: 15 }],
          service: {
            image: 'nginx:alpine',
            ports: [{ internal: 8080, protocol: 'http' }],
            healthcheck: { type: 'http', path: '/', expectStatus: 200 },
          },
        },
      },
    });
    expect(res.statusCode).toBe(201);
    const challenge = res.json() as Challenge;
    expect(challenge.status).toBe('published');
    expect(challenge.config.flag).toEqual({ type: 'regex', pattern: '^flag\\{[A-Z0-9]+\\}$' });
    expect(challenge.config.hints).toHaveLength(2);
    expect(challenge.config.firstBloodBonus).toBe(50);
    expect(challenge.config.unlock?.type).toBe('time');
    expect(challenge.bundle?.files?.[0].path).toBe('index.html');
    expect(challenge.bundle?.service?.image).toBe('nginx:alpine');
  });

  it('목록 — solveCount + 팀 멤버에게만 myStatus', async () => {
    const { slug, headers } = await freshEvent('challist');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'listed',
        title: 'Listed',
        description: 'd',
        category: 'web',
        points: 100,
      },
    });

    // 팀 없는 사용자 — myStatus 없음
    const listNoTeam = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges`,
      headers,
    });
    expect(listNoTeam.statusCode).toBe(200);
    const noTeamBody = listNoTeam.json() as { challenges: Challenge[] };
    expect(noTeamBody.challenges).toHaveLength(1);
    expect(noTeamBody.challenges[0].solveCount).toBe(0);
    expect(noTeamBody.challenges[0].myStatus).toBeUndefined();

    // 팀 생성 후 — myStatus 'unsolved'
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams`,
      headers,
      payload: { name: 'List Team' },
    });
    const listWithTeam = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges`,
      headers,
    });
    const withTeamBody = listWithTeam.json() as { challenges: Challenge[] };
    expect(withTeamBody.challenges[0].myStatus).toBe('unsolved');
  });

  it('상세 조회 — 미존재 404', async () => {
    const { slug, headers } = await freshEvent('chaldetail');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'detail-me',
        title: 'Detail',
        description: 'd',
        category: 'pwn',
        points: 300,
      },
    });
    const ok = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges/detail-me`,
      headers,
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as Challenge).points).toBe(300);

    const missing = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges/nope`,
      headers,
    });
    expect(missing.statusCode).toBe(404);
  });

  it('수정 — 필드 변경 + 검증', async () => {
    const { slug, headers } = await freshEvent('chalupd');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'upd-me',
        title: 'Before',
        description: 'd',
        category: 'misc',
        points: 100,
      },
    });
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/challenges/upd-me`,
      headers,
      payload: { title: 'After', points: 250, status: 'published', sortOrder: 5 },
    });
    expect(res.statusCode).toBe(200);
    const updated = res.json() as Challenge;
    expect(updated.title).toBe('After');
    expect(updated.points).toBe(250);
    expect(updated.status).toBe('published');
    expect(updated.sortOrder).toBe(5);

    const invalid = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/challenges/upd-me`,
      headers,
      payload: { points: 0 },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it('삭제 — 소프트 삭제(archived)', async () => {
    const { slug, headers } = await freshEvent('chaldel');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'del-me',
        title: 'Delete Me',
        description: 'd',
        category: 'forensics',
        points: 100,
      },
    });
    const res = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/events/${slug}/challenges/del-me`,
      headers,
    });
    expect(res.statusCode).toBe(204);

    const after = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges/del-me`,
      headers,
    });
    expect(after.statusCode).toBe(200);
    expect((after.json() as Challenge).status).toBe('archived');
  });

  it('권한 — 이벤트 생성자가 아닌 사용자는 쓰기 403', async () => {
    const { slug, headers } = await freshEvent('chalperm');
    const outsider = await registerUser(ctx.app);
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers: outsider.headers,
      payload: {
        slug: 'outsider-chal',
        title: 'T',
        description: 'D',
        category: 'misc',
        points: 100,
      },
    });
    expect(res.statusCode).toBe(403);
  });
});