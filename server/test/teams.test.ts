/**
 * 팀 API 테스트 — 슬러그/조인 코드 헬퍼 단위 + 생성/조인/목록/멤버 통합.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Team } from '@flagstorm/shared';
import {
  createJoinCode,
  generateJoinCode,
  kebabCase,
  uniqueTeamSlug,
} from '../src/api/teams.js';
import type { Db } from '../src/db/client.js';
import { users } from '../src/db/schema.js';
import {
  buildTestApp,
  createLiveEvent,
  promoteToOrganizer,
  registerUser,
  type TestContext,
} from './helpers.js';

describe('팀 헬퍼 (단위)', () => {
  it('kebabCase — 이름 → 슬러그 기본값', () => {
    expect(kebabCase('Red Team')).toBe('red-team');
    expect(kebabCase('  Hello   World  ')).toBe('hello-world');
    expect(kebabCase('Seoul! @ Cyber 2026')).toBe('seoul-cyber-2026');
    expect(kebabCase('!!!')).toBe('team');
    expect(kebabCase('한글 팀 이름')).toBe('team'); // 비아스키문자는 구분자로
  });

  it('uniqueTeamSlug — 충돌 시 -2, -3 접미사', () => {
    expect(uniqueTeamSlug('red-team', () => false)).toBe('red-team');
    expect(uniqueTeamSlug('red-team', (s) => s === 'red-team')).toBe('red-team-2');
    expect(
      uniqueTeamSlug('red-team', (s) => ['red-team', 'red-team-2'].includes(s)),
    ).toBe('red-team-3');
  });

  it('generateJoinCode — 8자 대문자 영숫자 (주입 rand로 결정론적)', () => {
    // 알파벳: A-Z(0-25) + 0-9(26-35)
    expect(generateJoinCode(() => 0)).toBe('AAAAAAAA');
    expect(generateJoinCode(() => 25)).toBe('ZZZZZZZZ');
    expect(generateJoinCode(() => 35)).toBe('99999999');
    const code = generateJoinCode();
    expect(code).toMatch(/^[A-Z0-9]{8}$/);
  });

  it('createJoinCode — 충돌 코드 재시도 후 유일한 코드 반환', async () => {
    // 첫 시도는 충돌(기존 행 반환), 두 번째 시도는 사용 가능(빈 배열)
    let call = 0;
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              call += 1;
              return call === 1 ? [{ id: 'existing-team' }] : [];
            },
          }),
        }),
      }),
    } as unknown as Db;

    const generated = ['DUPCODE1', 'UNIQCODE'];
    let i = 0;
    const code = await createJoinCode(fakeDb, () => generated[i++]!, 10);
    expect(code).toBe('UNIQCODE');
    expect(call).toBe(2);
  });

  it('createJoinCode — 허용 시도 초과 시 throw', async () => {
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: 'existing' }], // 항상 충돌
          }),
        }),
      }),
    } as unknown as Db;
    await expect(createJoinCode(fakeDb, () => 'ALWAYSSAME', 3)).rejects.toThrow(
      /unique join code/,
    );
  });
});

describe('팀 API (통합)', () => {
  let ctx: TestContext;

  async function freshEvent(prefix = 'team'): Promise<{
    slug: string;
    headers: Record<string, string>;
  }> {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = `${prefix}-${randomUUID().slice(0, 8)}`;
    await createLiveEvent(ctx.app, user.headers, slug);
    return { slug, headers: user.headers };
  }

  async function setup(): Promise<TestContext> {
    ctx = await buildTestApp();
    return ctx;
  }

  it('팀 생성 — 자동 슬러그(kebab-case) + 8자 조인 코드 + captain', async () => {
    await setup();
    const { slug, headers } = await freshEvent();
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams`,
      headers,
      payload: { name: 'Red Dragons' },
    });
    expect(res.statusCode).toBe(201);
    const team = res.json() as Team;
    expect(team.slug).toBe('red-dragons');
    expect(team.name).toBe('Red Dragons');
    expect(team.joinCode).toMatch(/^[A-Z0-9]{8}$/);
    expect(team.memberCount).toBe(1);
    expect(team.eventId).toBeDefined();

    // 생성자가 captain으로 등록
    const members = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/teams/${team.id}/members`,
      headers,
    });
    expect(members.statusCode).toBe(200);
    const memberBody = members.json() as {
      members: Array<{ role: string; user: { displayName: string } }>;
    };
    expect(memberBody.members).toHaveLength(1);
    expect(memberBody.members[0].role).toBe('captain');
  });

  it('같은 이름 팀 — 슬러그 중복 시 접미사', async () => {
    await setup();
    const { slug, headers } = await freshEvent('dupeslug');
    const first = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams`,
      headers,
      payload: { name: 'Phoenix' },
    });
    expect(first.statusCode).toBe(201);
    expect((first.json() as Team).slug).toBe('phoenix');

    const second = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams`,
      headers,
      payload: { name: 'Phoenix' },
    });
    expect(second.statusCode).toBe(201);
    expect((second.json() as Team).slug).toBe('phoenix-2');
  });

  it('조인 코드 참여 — 새 멤버 추가, 중복 조인 409, 오답 코드 404', async () => {
    await setup();
    const { slug, headers } = await freshEvent('join');
    const team = await ctx.app
      .inject({
        method: 'POST',
        url: `/api/events/${slug}/teams`,
        headers,
        payload: { name: 'Join Test Team' },
      })
      .then((r) => r.json() as Team);

    // 새 사용자가 조인 코드로 참여 (소문자 입력도 허용 — 대문자 정규화)
    const joiner = await registerUser(ctx.app);
    const joined = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams/join`,
      headers: joiner.headers,
      payload: { joinCode: team.joinCode.toLowerCase() },
    });
    expect(joined.statusCode).toBe(201);
    const joinedBody = joined.json() as {
      team: Team;
      member: { userId: string; role: string };
    };
    expect(joinedBody.team.id).toBe(team.id);
    expect(joinedBody.member.userId).toBe(joiner.id);
    expect(joinedBody.member.role).toBe('member');

    // 중복 조인 — 409
    const again = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams/join`,
      headers: joiner.headers,
      payload: { joinCode: team.joinCode },
    });
    expect(again.statusCode).toBe(409);

    // 다른 이벤트의 코드 — 404
    const other = await freshEvent('other');
    const wrongEvent = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${other.slug}/teams/join`,
      headers: joiner.headers,
      payload: { joinCode: team.joinCode },
    });
    expect(wrongEvent.statusCode).toBe(404);

    // 존재하지 않는 코드 — 404
    const missing = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams/join`,
      headers: joiner.headers,
      payload: { joinCode: 'ZZZZ9999' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('멤버 목록 PII — 이메일은 organizer/admin 또는 팀 멤버에게만', async () => {
    await setup();
    const { slug, headers } = await freshEvent('pii');
    const team = await ctx.app
      .inject({
        method: 'POST',
        url: `/api/events/${slug}/teams`,
        headers,
        payload: { name: 'PII Team' },
      })
      .then((r) => r.json() as Team);

    // 1. 팀 멤버 — 이메일 노출
    const member = await registerUser(ctx.app);
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams/join`,
      headers: member.headers,
      payload: { joinCode: team.joinCode },
    });
    const memberView = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/teams/${team.id}/members`,
      headers: member.headers,
    });
    expect(memberView.statusCode).toBe(200);
    const memberBody = memberView.json() as {
      members: Array<{ user: { id: string; displayName: string; email?: string } }>;
    };
    expect(memberBody.members).toHaveLength(2); // captain + member
    for (const m of memberBody.members) {
      expect(typeof m.user.email).toBe('string');
    }

    // 2. 비멤버 일반 사용자(player) — 이메일 숨김, displayName만
    const outsider = await registerUser(ctx.app);
    const outsiderView = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/teams/${team.id}/members`,
      headers: outsider.headers,
    });
    expect(outsiderView.statusCode).toBe(200);
    const outsiderBody = outsiderView.json() as {
      members: Array<{ user: { id: string; displayName: string; email?: string } }>;
    };
    expect(outsiderBody.members).toHaveLength(2);
    for (const m of outsiderBody.members) {
      expect(m.user.displayName).toBeDefined();
      expect(m.user.email).toBeUndefined();
    }

    // 3. organizer — 이메일 노출
    const organizer = await registerUser(ctx.app);
    await ctx.db
      .update(users)
      .set({ role: 'organizer' })
      .where(eq(users.id, organizer.id));
    const orgView = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/teams/${team.id}/members`,
      headers: organizer.headers,
    });
    const orgBody = orgView.json() as {
      members: Array<{ user: { email?: string } }>;
    };
    for (const m of orgBody.members) {
      expect(typeof m.user.email).toBe('string');
    }
  });

  it('팀 목록 — memberCount 반영', async () => {
    await setup();
    const { slug, headers } = await freshEvent('list');
    const team = await ctx.app
      .inject({
        method: 'POST',
        url: `/api/events/${slug}/teams`,
        headers,
        payload: { name: 'List Team' },
      })
      .then((r) => r.json() as Team);

    const member = await registerUser(ctx.app);
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams/join`,
      headers: member.headers,
      payload: { joinCode: team.joinCode },
    });

    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/teams`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { teams: Team[] };
    const found = body.teams.find((t) => t.id === team.id);
    expect(found).toBeDefined();
    expect(found?.memberCount).toBe(2);
  });

  it('미인증 — 401', async () => {
    await setup();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/events/whatever/teams',
      payload: { name: 'X' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('잘못된 이벤트 슬러그 — 404', async () => {
    await setup();
    const user = await registerUser(ctx.app);
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/events/no-such-event/teams',
      headers: user.headers,
      payload: { name: 'X' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('M5 — 사용자당 이벤트별 팀 생성 수 상한 (3개 초과 생성 409)', async () => {
    await setup();
    const { slug, headers } = await freshEvent('teamcap');
    for (let i = 1; i <= 3; i++) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/teams`,
        headers,
        payload: { name: `Team ${i}` },
      });
      expect(res.statusCode, `team ${i}`).toBe(201);
    }
    const fourth = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams`,
      headers,
      payload: { name: 'Team 4' },
    });
    expect(fourth.statusCode).toBe(409);
  });

  it('M5 — 팀 정원(12명) 초과 조인 409', async () => {
    await setup();
    const { slug, headers } = await freshEvent('teamfull');
    const team = (
      await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/teams`,
        headers,
        payload: { name: 'Full Team' },
      })
    ).json() as Team;

    // 생성자(captain) 포함 12명까지 조인 허용 — 11명 추가 조인
    for (let i = 0; i < 11; i++) {
      const member = await registerUser(ctx.app);
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/teams/join`,
        headers: member.headers,
        payload: { joinCode: team.joinCode },
      });
      expect(res.statusCode, `member ${i + 2}`).toBe(201);
    }
    // 13번째 조인 — 정원 초과 409
    const extra = await registerUser(ctx.app);
    const overflow = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/teams/join`,
      headers: extra.headers,
      payload: { joinCode: team.joinCode },
    });
    expect(overflow.statusCode).toBe(409);
  });
});