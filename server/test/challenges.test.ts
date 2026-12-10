/**
 * 문제 API 통합 테스트 — CRUD + 기본 config 채움 + 목록 파생 필드.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Challenge } from '@flagstorm/shared';
import {
  buildTestApp,
  createLiveEvent,
  promoteToOrganizer,
  registerUser,
  type TestContext,
} from './helpers.js';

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
    await promoteToOrganizer(ctx.db, user.id);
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
    expect(challenge.config.flag).toEqual({
      type: 'static',
      value: 'FLAGSTORM{changeme}',
    });
    expect(challenge.config.hints).toEqual([]);
    expect(challenge.config.unlock).toEqual({ type: 'immediate' });
  });

  it('플래그 검증 — 타입별 필수 필드 강제 (빈 값 → 400)', async () => {
    const { slug, headers } = await freshEvent('chalflag');
    const base = {
      title: 'T',
      description: 'D',
      category: 'misc',
      points: 100,
    };

    // static: 빈 value → 400
    const emptyStatic = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        ...base,
        slug: 'flag-empty-static',
        config: { flag: { type: 'static', value: '' } },
      },
    });
    expect(emptyStatic.statusCode).toBe(400);

    // static: 공백뿐인 value → 400
    const blankStatic = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        ...base,
        slug: 'flag-blank-static',
        config: { flag: { type: 'static', value: '   ' } },
      },
    });
    expect(blankStatic.statusCode).toBe(400);

    // static: value 누락 → 400
    const missingStatic = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        ...base,
        slug: 'flag-missing-static',
        config: { flag: { type: 'static' } },
      },
    });
    expect(missingStatic.statusCode).toBe(400);

    // regex: 빈 pattern → 400
    const emptyRegex = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        ...base,
        slug: 'flag-empty-regex',
        config: { flag: { type: 'regex', pattern: '' } },
      },
    });
    expect(emptyRegex.statusCode).toBe(400);

    // dynamic_hmac: value/pattern 없이도 허용 → 201
    const hmac = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        ...base,
        slug: 'flag-dynamic-hmac',
        config: { flag: { type: 'dynamic_hmac' } },
      },
    });
    expect(hmac.statusCode).toBe(201);
    expect((hmac.json() as Challenge).config.flag.type).toBe('dynamic_hmac');

    // 유효한 static/regex → 201
    const okStatic = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        ...base,
        slug: 'flag-ok-static',
        config: { flag: { type: 'static', value: 'FLAGSTORM{ok}' } },
      },
    });
    expect(okStatic.statusCode).toBe(201);
    expect((okStatic.json() as Challenge).config.flag).toEqual({
      type: 'static',
      value: 'FLAGSTORM{ok}',
    });

    const okRegex = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        ...base,
        slug: 'flag-ok-regex',
        config: { flag: { type: 'regex', pattern: '^flag\\{.+\\}$' } },
      },
    });
    expect(okRegex.statusCode).toBe(201);
    expect((okRegex.json() as Challenge).config.flag).toEqual({
      type: 'regex',
      pattern: '^flag\\{.+\\}$',
    });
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

  it('참가자 뷰 — 비작성자는 published만, flag/hints 정답 필드 가림', async () => {
    const { slug, headers } = await freshEvent('chalview');
    // 작성자(이벤트 생성자)가 상태 다른 문제 3개 생성
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'view-draft',
        title: 'Draft',
        description: 'd',
        category: 'web',
        points: 100,
        status: 'draft',
      },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'view-published',
        title: 'Published',
        description: 'd',
        category: 'web',
        points: 200,
        status: 'published',
        config: {
          flag: { type: 'static', value: 'FLAGSTORM{view}' },
          hints: [
            { id: 'h1', text: '힌트 본문 하나', cost: 10 },
            { id: 'h2', text: '힌트 본문 둘', cost: 20 },
          ],
        },
      },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'view-hidden',
        title: 'Hidden',
        description: 'd',
        category: 'web',
        points: 300,
        status: 'hidden',
      },
    });

    // 비로그인 접근도 공개 (관전 모드) — published만, 정답 필드 가림
    const anon = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges`,
    });
    expect(anon.statusCode).toBe(200);
    const anonBody = anon.json() as { challenges: Challenge[] };
    expect(anonBody.challenges.map((c) => c.slug)).toEqual(['view-published']);
    expect(anonBody.challenges[0].config.flag).toEqual({ type: 'static' });

    // 비작성자 플레이어 — published만, 정답 필드 가림
    const player = await registerUser(ctx.app);
    const list = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges`,
      headers: player.headers,
    });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { challenges: Challenge[] };
    expect(body.challenges.map((c) => c.slug)).toEqual(['view-published']);
    const chal = body.challenges[0];
    // flag: type만 (value/pattern/dynamicSecretRef 숨김)
    expect(chal.config.flag).toEqual({ type: 'static' });
    // hints: {id, cost}만 (text/revealAt 숨김)
    expect(chal.config.hints).toEqual([
      { id: 'h1', cost: 10 },
      { id: 'h2', cost: 20 },
    ]);
    // 팀 없는 플레이어 — myStatus 없음
    expect(chal.myStatus).toBeUndefined();

    // 상세 — 비작성자에게 draft는 404
    const draftDetail = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges/view-draft`,
      headers: player.headers,
    });
    expect(draftDetail.statusCode).toBe(404);

    // 작성자 뷰 — 전체 config
    const writerList = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges`,
      headers,
    });
    const writerBody = writerList.json() as { challenges: Challenge[] };
    expect(writerBody.challenges.map((c) => c.slug).sort()).toEqual([
      'view-draft',
      'view-hidden',
      'view-published',
    ]);
    const published = writerBody.challenges.find(
      (c) => c.slug === 'view-published',
    );
    expect(published?.config.flag).toEqual({
      type: 'static',
      value: 'FLAGSTORM{view}',
    });
    expect(published?.config.hints).toEqual([
      { id: 'h1', text: '힌트 본문 하나', cost: 10 },
      { id: 'h2', text: '힌트 본문 둘', cost: 20 },
    ]);
  });

  it('PATCH config — deep-merge로 기존 필드 보존', async () => {
    const { slug, headers } = await freshEvent('chalmerge');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/challenges`,
      headers,
      payload: {
        slug: 'merge-me',
        title: 'Merge',
        description: 'd',
        category: 'web',
        points: 100,
        config: {
          flag: { type: 'static', value: 'FLAGSTORM{merge}' },
          hints: [{ id: 'h1', text: '원래 힌트', cost: 10 }],
          unlock: { type: 'immediate' },
        },
      },
    });

    // 부분 패치: hints만 교체
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/challenges/merge-me`,
      headers,
      payload: {
        config: { hints: [{ id: 'h1', text: '업데이트 힌트', cost: 15 }] },
      },
    });
    expect(res.statusCode).toBe(200);
    const updated = res.json() as Challenge;
    // 변경된 필드
    expect(updated.config.hints).toEqual([
      { id: 'h1', text: '업데이트 힌트', cost: 15 },
    ]);
    // deep-merge로 보존된 필드
    expect(updated.config.flag).toEqual({
      type: 'static',
      value: 'FLAGSTORM{merge}',
    });
    expect(updated.config.unlock).toEqual({ type: 'immediate' });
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

  it('상세 조회 — 슬러그 또는 uuid 해석, 미존재 404', async () => {
    const { slug, headers } = await freshEvent('chaldetail');
    const created = await ctx.app.inject({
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
    expect(created.statusCode).toBe(201);
    const challengeId = (created.json() as Challenge).id;

    // 슬러그로 조회
    const bySlug = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges/detail-me`,
      headers,
    });
    expect(bySlug.statusCode).toBe(200);
    expect((bySlug.json() as Challenge).points).toBe(300);

    // uuid로 조회 (Stream D 경로 계약 — 이중 해석)
    const byUuid = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/challenges/${challengeId}`,
      headers,
    });
    expect(byUuid.statusCode).toBe(200);
    expect((byUuid.json() as Challenge).id).toBe(challengeId);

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