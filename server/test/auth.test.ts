/**
 * 인증 테스트 — 토큰 서명/검증 단위 + register/login/me/logout 통합 (argon2 왕복).
 */
import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { User } from '@flagstorm/shared';
import {
  decideInitialRole,
  requireAuth,
  requireRole,
  signToken,
  verifyToken,
} from '../src/api/auth.js';
import { users } from '../src/db/schema.js';
import { buildTestApp, registerUser, type TestContext } from './helpers.js';

const SECRET = 'unit-test-secret-0123456789';

describe('signToken / verifyToken (단위)', () => {
  it('페이로드 왕복 — sub/role/exp 7일', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const token = signToken({ sub: 'user-1', role: 'player' }, SECRET, now);
    const payload = verifyToken(token, SECRET, now);
    expect(payload.sub).toBe('user-1');
    expect(payload.role).toBe('player');
    expect(payload.iat).toBe(Math.floor(now.getTime() / 1000));
    expect(payload.exp).toBe(payload.iat + 7 * 24 * 60 * 60);
  });

  it('잘못된 시크릿이면 검증 실패', () => {
    const token = signToken({ sub: 'user-1', role: 'admin' }, SECRET);
    expect(() => verifyToken(token, 'wrong-secret-0123456789ab')).toThrow(
      /signature/,
    );
  });

  it('서명 변조면 검증 실패', () => {
    const token = signToken({ sub: 'user-1', role: 'player' }, SECRET);
    const [h, p] = token.split('.');
    expect(() => verifyToken(`${h}.${p}.AAAAbad signatures`, SECRET)).toThrow();
  });

  it('형식이 잘못되면 검증 실패', () => {
    expect(() => verifyToken('not-a-token', SECRET)).toThrow(/format/);
    expect(() => verifyToken('a.b', SECRET)).toThrow(/format/);
  });

  it('만료된 토큰은 검증 실패', () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const token = signToken({ sub: 'user-1', role: 'player' }, SECRET, eightDaysAgo);
    expect(() => verifyToken(token, SECRET)).toThrow(/expired/);
  });

  it('잘못된 role 클레임은 검증 실패 (서명은 유효)', () => {
    const now = new Date();
    const epoch = Math.floor(now.getTime() / 1000);
    const header = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: 'user-1',
        role: 'superuser', // 유효하지 않은 역할
        iat: epoch,
        exp: epoch + 3600,
      }),
    ).toString('base64url');
    const sig = createHmac('sha256', SECRET)
      .update(`${header}.${payload}`)
      .digest('base64url');
    expect(() => verifyToken(`${header}.${payload}.${sig}`, SECRET)).toThrow();
  });
});

describe('인증 라우트 (통합)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('register — 201 + 사용자/토큰 반환, 이메일 소문자 정규화, argon2id 해시', async () => {
    // 컨테이너 재사용(영속 DB) 전제 — 식별자는 실행마다 고유해야 한다
    const local = `mixedcase-${randomUUID().slice(0, 8)}`;
    // H3 부트스트랩 전제 확정: 관리자가 이미 존재하는 상태에서 등록 →
    // 기본 player. (영속 DB 상태와 무관하게 결정론적 — 부트스트랩 경로
    // (managerCount=0 → admin)는 decideInitialRole 단위 테스트가 커버.)
    await ctx.db.insert(users).values({
      email: `mgr-${randomUUID().slice(0, 8)}@test.flagstorm`,
      passwordHash: '$argon2id$fake-hash-for-test',
      displayName: 'Test Manager',
      role: 'organizer',
    });
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: `${local}@Example.COM`,
        password: 'Password123!',
        displayName: 'Mixed Case',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      user: { email: string; role: string; locale: string };
      token: string;
    };
    expect(body.user.email).toBe(`${local}@example.com`);
    expect(body.user.role).toBe('player');
    expect(body.user.locale).toBe('ko');
    expect(body.token.split('.')).toHaveLength(3);
    // 세션 쿠키가 httpOnly로 설정되었는지
    const setCookie = res.headers['set-cookie'];
    expect(String(setCookie)).toContain('flagstorm_session=');
    expect(String(setCookie)).toContain('HttpOnly');

    // DB에 argon2id 해시로 저장되었는지
    const [row] = await ctx.db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.email, `${local}@example.com`));
    expect(row.passwordHash.startsWith('$argon2id$')).toBe(true);
  });

  it('H3 등록 역할 부트스트랩 — 관리자 0명 → admin, 이후 → player (단위)', () => {
    // first-user-admin: 초기 운영자 진입 경로 (닭-달걀 문제 해결)
    expect(decideInitialRole(0)).toBe('admin');
    // 관리자가 존재하면 기본 player (다수 운영자는 admin의 PATCH 승격)
    expect(decideInitialRole(1)).toBe('player');
    expect(decideInitialRole(7)).toBe('player');
  });

  it('H3 등록 역할 — 관리자 존재 DB에서 등록 시 player 역할 영속', async () => {
    const local = `rolecheck-${randomUUID().slice(0, 8)}`;
    // 관리자를 DB 수준에서 보장 (결정론적 전제)
    await ctx.db.insert(users).values({
      email: `mgr2-${randomUUID().slice(0, 8)}@test.flagstorm`,
      passwordHash: '$argon2id$fake-hash-for-test',
      displayName: 'Test Manager 2',
      role: 'admin',
    });
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: `${local}@test.flagstorm`,
        password: 'Password123!',
        displayName: 'Role Check',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { user: { role: string } };
    expect(body.user.role).toBe('player');
    // DB 영속 확인 — 부트스트랩 역할이 컬럼에 반영되었는지
    const [row] = await ctx.db
      .select({ role: users.role })
      .from(users)
      .where(eq(users.email, `${local}@test.flagstorm`));
    expect(row.role).toBe('player');
  });

  it('login — argon2 검증 왕복 (성공/실패)', async () => {
    const user = await registerUser(ctx.app, { displayName: 'Login Test' });
    const ok = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: user.email, password: user.password },
    });
    expect(ok.statusCode).toBe(200);
    const okBody = ok.json() as { user: { email: string }; token: string };
    expect(okBody.user.email).toBe(user.email);
    expect(okBody.token.split('.')).toHaveLength(3);

    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: user.email, password: 'WrongPassword123!' },
    });
    expect(bad.statusCode).toBe(401);

    const unknown = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: `nobody-${randomUUID().slice(0, 8)}@example.com`,
        password: 'Password123!',
      },
    });
    expect(unknown.statusCode).toBe(401);
  });

  it('login — 대소문자 무시 이메일 (소문자 정규화 후 조회)', async () => {
    const user = await registerUser(ctx.app);
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: user.email.toUpperCase(), password: user.password },
    });
    expect(res.statusCode).toBe(200);
  });

  it('로그인 브루트포스 — 1분 내 11번째 시도는 429', async () => {
    // 레이트 리밋 상태는 앱 인스턴스 단위 — 별도 인스턴스에서 격리 검증
    const bf = await buildTestApp();
    try {
      const user = await registerUser(bf.app);
      for (let i = 0; i < 10; i++) {
        const res = await bf.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { email: user.email, password: 'WrongPassword123!' },
        });
        // 첫 10회: 비밀번호 오류 401 — 레이트 리밋 미적용
        expect(res.statusCode, `attempt ${i + 1}`).toBe(401);
      }
      const eleventh = await bf.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: user.email, password: 'WrongPassword123!' },
      });
      expect(eleventh.statusCode).toBe(429);
    } finally {
      await bf.close();
    }
  });

  it('중복 이메일 register — 409', async () => {
    const email = `dupe-${randomUUID().slice(0, 8)}@test.flagstorm`;
    const first = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, password: 'Password123!', displayName: 'First' },
    });
    expect(first.statusCode).toBe(201);
    const second = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: email.toUpperCase(), password: 'Password123!', displayName: 'Second' },
    });
    expect(second.statusCode).toBe(409);
  });

  it('register 검증 — 비밀번호 8자 미만 400, 잘못된 이메일 400', async () => {
    const short = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'short@example.com', password: 'abc', displayName: 'X' },
    });
    expect(short.statusCode).toBe(400);

    const badEmail = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'not-an-email', password: 'Password123!', displayName: 'X' },
    });
    expect(badEmail.statusCode).toBe(400);
  });

  it('me — Bearer 토큰으로 현재 사용자 조회', async () => {
    const user = await registerUser(ctx.app, { displayName: 'Me Test' });
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: user.headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { user: { id: string; displayName: string } };
    expect(body.user.id).toBe(user.id);
    expect(body.user.displayName).toBe('Me Test');
  });

  it('me — 쿠키 인증도 동작', async () => {
    const user = await registerUser(ctx.app);
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `flagstorm_session=${user.token}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it('me — 미인증 401, 잘못된 토큰 401', async () => {
    const noAuth = await ctx.app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(noAuth.statusCode).toBe(401);

    const badToken = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: 'Bearer garbage.token.here' },
    });
    expect(badToken.statusCode).toBe(401);
  });

  it('logout — 204 + 쿠키 만료', async () => {
    const user = await registerUser(ctx.app);
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: user.headers,
    });
    expect(res.statusCode).toBe(204);
    const setCookie = res.headers['set-cookie'];
    expect(String(setCookie)).toContain('flagstorm_session=');
  });

  it('보안 헤더가 응답에 포함된다', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
  });

  it('CORS — 허용 목록 출처에는 CORS 헤더, 그 외 출처에는 미부여', async () => {
    // 기본 허용 목록: http://localhost:5173 (개발용 Vite)
    const allowed = await ctx.app.inject({
      method: 'GET',
      url: '/api/events',
      headers: { origin: 'http://localhost:5173' },
    });
    expect(allowed.headers['access-control-allow-origin']).toBe(
      'http://localhost:5173',
    );
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');

    const denied = await ctx.app.inject({
      method: 'GET',
      url: '/api/events',
      headers: { origin: 'http://evil.example' },
    });
    // 허용되지 않은 출처 — CORS 허용 헤더가 없어야 한다
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('healthz/readyz — 실제 인프라 확인', async () => {
    const health = await ctx.app.inject({ method: 'GET', url: '/healthz' });
    expect(health.json()).toEqual({ status: 'ok' });

    const ready = await ctx.app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    const body = ready.json() as { status: string; checks: Record<string, string> };
    expect(body.status).toBe('ok');
    expect(body.checks.db).toBe('ok');
    expect(body.checks.redis).toBe('ok');
  });

  it('requireAuth / requireRole 가드 — 401/403/통과', async () => {
    const requireAuthGuard = requireAuth(ctx.app);
    const requireOrganizer = requireRole(ctx.app, ['organizer', 'admin']);

    const playerUser = {
      id: randomUUID(),
      email: 'guard@test.flagstorm',
      displayName: 'G',
      locale: 'ko',
      role: 'player',
      createdAt: new Date().toISOString(),
    } satisfies User;
    const adminUser = { ...playerUser, id: randomUUID(), role: 'admin' } satisfies User;

    // 미인증 — 둘 다 401
    await expect(requireAuthGuard({ user: null })).rejects.toMatchObject({
      statusCode: 401,
    });
    await expect(requireOrganizer({ user: null })).rejects.toMatchObject({
      statusCode: 401,
    });

    // 역할 불일치 — 403
    await expect(requireOrganizer({ user: playerUser })).rejects.toMatchObject({
      statusCode: 403,
    });

    // 역할 일치 — 통과 (resolve)
    await expect(requireOrganizer({ user: adminUser })).resolves.toBeUndefined();
    // 인증만 요구 — player도 통과
    await expect(requireAuthGuard({ user: playerUser })).resolves.toBeUndefined();
  });

  it('이메일 유니크 제약이 DB 수준에도 존재한다', async () => {
    // 앱 계층 우회 시에도 DB 유니크 제약이 중복을 거부해야 한다
    const email = `db-unique-${randomUUID().slice(0, 8)}@test.flagstorm`;
    await ctx.db
      .insert(users)
      .values({ email, passwordHash: 'hash-a', displayName: 'A' });
    await expect(
      ctx.db
        .insert(users)
        .values({ email, passwordHash: 'hash-b', displayName: 'B' }),
    ).rejects.toThrow();
  });
});