/**
 * 인증 — 이메일+비밀번호(argon2id) + 상태 없는 HMAC 서명 세션 토큰 (FR-U1).
 *
 * 토큰 형식: JWT 스타일 base64url(header).base64url(payload).base64url(HMAC-SHA256)
 * — node:crypto만 사용 (외부 JWT 라이브러리 불필요).
 * 전달: httpOnly 쿠키 + Authorization: Bearer 병행 (API 클라이언트용).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { eq, inArray, sql } from 'drizzle-orm';
import type { User, UserRole } from '@flagstorm/shared';
import { users } from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { AppDeps, AppOptions } from '../app.js';
import { mapUser } from './mappers.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** 인증 미들웨어가 채운 현재 사용자 (미인증 시 null) */
    user: User | null;
  }
}

export const SESSION_COOKIE = 'flagstorm_session';
/** 세션 유효 기간: 7일 */
export const TOKEN_TTL_SEC = 7 * 24 * 60 * 60;

const USER_ROLES: UserRole[] = ['player', 'author', 'organizer', 'admin'];

export interface TokenPayload {
  sub: string;
  role: UserRole;
  /** issued at (epoch sec) */
  iat: number;
  /** expires at (epoch sec) */
  exp: number;
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/** HMAC-SHA256 서명 토큰 발급. now 주입 가능 (단위 테스트 결정성). */
export function signToken(
  payload: { sub: string; role: UserRole },
  secret: string,
  now: Date = new Date(),
): string {
  const epoch = Math.floor(now.getTime() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const full: TokenPayload = {
    sub: payload.sub,
    role: payload.role,
    iat: epoch,
    exp: epoch + TOKEN_TTL_SEC,
  };
  const h = base64url(JSON.stringify(header));
  const p = base64url(JSON.stringify(full));
  const sig = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}

/** 토큰 검증 — 서명·만료·페이로드 구조 확인. 실패 시 Error throw. */
export function verifyToken(
  token: string,
  secret: string,
  now: Date = new Date(),
): TokenPayload {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('invalid token format');
  const [h, p, s] = parts;
  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const provided = Buffer.from(s, 'base64url');
  if (
    expected.length !== provided.length ||
    !timingSafeEqual(expected, provided)
  ) {
    throw new Error('invalid token signature');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch {
    throw new Error('invalid token payload');
  }
  if (
    typeof payload !== 'object' ||
    payload === null ||
    typeof (payload as TokenPayload).sub !== 'string' ||
    !(payload as TokenPayload).sub ||
    !USER_ROLES.includes((payload as TokenPayload).role) ||
    typeof (payload as TokenPayload).exp !== 'number'
  ) {
    throw new Error('invalid token payload');
  }
  if ((payload as TokenPayload).exp * 1000 <= now.getTime()) {
    throw new Error('token expired');
  }
  return payload as TokenPayload;
}

function extractToken(req: {
  cookies: Record<string, string | undefined>;
  headers: Record<string, string | string[] | undefined>;
}): string | null {
  const fromCookie = req.cookies[SESSION_COOKIE];
  if (fromCookie) return fromCookie;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice('Bearer '.length).trim();
    if (token) return token;
  }
  return null;
}

export interface AuthPluginOptions {
  sessionSecret: string;
  db: Db;
  /** HTTPS 배포 시 true (쿠키 Secure 플래그) */
  cookieSecure?: boolean;
}

/**
 * 인증 플러그인 등록: req.user 데코레이션 + 모든 요청의 토큰 해석.
 * 토큰이 없거나 유효하지 않으면 req.user = null (경로는 자체 가드 사용).
 */
export function registerAuth(app: FastifyInstance, options: AuthPluginOptions): void {
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (req) => {
    const token = extractToken(req);
    if (!token) {
      req.user = null;
      return;
    }
    try {
      const payload = verifyToken(token, options.sessionSecret);
      const row = await options.db.query.users.findFirst({
        where: eq(users.id, payload.sub),
      });
      req.user = row ? mapUser(row) : null;
    } catch {
      req.user = null;
    }
  });
}

/** 인증 필수 가드 (401) */
export function requireAuth(app: FastifyInstance) {
  return async function requireAuthHandler(
    req: { user: User | null },
  ): Promise<void> {
    if (!req.user) throw app.httpErrors.unauthorized('Authentication required');
  };
}

/** 역할 필수 가드 (401 미인증 / 403 역할 불일치) */
export function requireRole(app: FastifyInstance, roles: UserRole[]) {
  return async function requireRoleHandler(req: {
    user: User | null;
  }): Promise<void> {
    if (!req.user) throw app.httpErrors.unauthorized('Authentication required');
    if (!roles.includes(req.user.role)) {
      throw app.httpErrors.forbidden(
        `Requires one of roles: ${roles.join(', ')}`,
      );
    }
  };
}

/**
 * 사용자 미발견 시에도 argon2 검증을 수행하기 위한 더미 해시 (프로세스당 1회 생성).
 * 로그인 타이밍 사이드채널(사용자 열거) 완화용 — 실제 해시와 동일한 검증 비용을 낸다.
 */
let dummyHashPromise: Promise<string> | null = null;
function getDummyHash(): Promise<string> {
  dummyHashPromise ??= argon2.hash('flagstorm-dummy-password-for-timing', {
    type: argon2.argon2id,
  });
  return dummyHashPromise;
}

const registerSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(8).max(128),
  displayName: z.string().min(1).max(100),
  locale: z.enum(['ko', 'en']).optional(),
});

/**
 * H3 — 등록 역할 결정 (first-user-admin 부트스트랩, review-testing 권장).
 *
 * 갭: 플랫폼에 초기 운영자 진입 경로가 없다 — PATCH /api/admin/users/:userId
 * 는 이미 organizer/admin이 있어야 호출 가능(닭-달걀), 등록 시 역할 선택지도
 * 없다. 결정: organizer/admin이 전혀 없는 상태에서 첫 등록자가 admin이
 * 된다. 이후 등록은 기본 player, 다수 운영자는 admin이
 * PATCH /admin/users/:userId로 승격시킨다 (다수 운영자 대회 대비).
 *
 * 경합: 동시 첫 등록 2건이 모두 managerCount=0을 보면 둘 다 admin이 될 수
 * 있다 — 무해 (둘 다 관리자 권한). 결정적 단위 테스트 가능 PURE 함수.
 */
export function decideInitialRole(existingManagerCount: number): UserRole {
  return existingManagerCount === 0 ? 'admin' : 'player';
}

const loginSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(1).max(128),
});

function cookieOptions(options: AppOptions) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: options.cookieSecure ?? false,
    path: '/',
    maxAge: TOKEN_TTL_SEC,
  };
}

/** POST /api/auth/register, /login, /logout, GET /api/auth/me */
export function authRoutes(deps: AppDeps, options: AppOptions): FastifyPluginAsync {
  return async function authPlugin(app: FastifyInstance) {
    const { db } = deps;

    // 가입 스팸 완화: 로그인과 동일 패턴의 라우트 레벨 레이트 리밋
    // (전역 기본값과 별개 — 계정 대량 생성 완화). 상한은 플랫폼 표준
    // 분당 한계(60)와 동일한 규모로 잡는다.
    app.post(
      '/auth/register',
      {
        config: {
          rateLimit: {
            max: options.registerRateLimit ?? 60,
            timeWindow: '1 minute',
          },
        },
      },
      async (req, reply) => {
        const parsed = registerSchema.safeParse(req.body);
        if (!parsed.success) {
          throw app.httpErrors.badRequest(
            parsed.error.issues
              .map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`)
              .join('; '),
          );
        }
        const body = parsed.data;
        // 스키마가 cittext가 아니라 앱 계층에서 소문자 정규화
        const email = body.email.toLowerCase();
        const passwordHash = await argon2.hash(body.password, {
          type: argon2.argon2id,
        });
        // H3 — first-user-admin 부트스트랩: organizer/admin이 없는 플랫폼의
        // 첫 등록자를 admin으로 (초기 운영자 진입 경로). 이후 기본 player.
        const [{ managerCount }] = await db
          .select({ managerCount: sql<number>`COUNT(*)::int` })
          .from(users)
          .where(inArray(users.role, ['organizer', 'admin']));
        const initialRole = decideInitialRole(managerCount);
        let row;
        try {
          [row] = await db
            .insert(users)
            .values({
              email,
              passwordHash,
              displayName: body.displayName,
              locale: body.locale ?? 'ko',
              role: initialRole,
            })
            .returning();
        } catch (err) {
          if ((err as { code?: string }).code === '23505') {
            throw app.httpErrors.conflict('Email already registered');
          }
          throw err;
        }
        const user = mapUser(row);
        const token = signToken({ sub: user.id, role: user.role }, options.sessionSecret);
        reply.setCookie(SESSION_COOKIE, token, cookieOptions(options));
        return reply.code(201).send({ user, token });
      },
    );

    // 브루트포스 완화: 로그인 전용 레이트 리밋 (전역 기본값과 별개)
    app.post(
      '/auth/login',
      {
        config: {
          rateLimit: { max: 10, timeWindow: '1 minute' },
        },
      },
      async (req, reply) => {
        const parsed = loginSchema.safeParse(req.body);
        if (!parsed.success) {
          throw app.httpErrors.badRequest(
            parsed.error.issues
              .map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`)
              .join('; '),
          );
        }
        const email = parsed.data.email.toLowerCase();
        const row = await db.query.users.findFirst({
          where: eq(users.email, email),
        });
        // 타이밍 균일화: 사용자가 없어도 DUMMY_HASH 대비 verify를 수행한다
        const hashToVerify = row ? row.passwordHash : await getDummyHash();
        const valid = await argon2.verify(hashToVerify, parsed.data.password);
        if (!row || !valid) {
          throw app.httpErrors.unauthorized('Invalid email or password');
        }
        const user = mapUser(row);
        const token = signToken({ sub: user.id, role: user.role }, options.sessionSecret);
        reply.setCookie(SESSION_COOKIE, token, cookieOptions(options));
        return reply.send({ user, token });
      },
    );

    app.post('/auth/logout', async (_req, reply) => {
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return reply.code(204).send();
    });

    app.get(
      '/auth/me',
      { preHandler: requireAuth(app) },
      async (req) => ({ user: req.user }),
    );
  };
}