/**
 * 팀 API — 생성(자동 슬러그/조인 코드), 조인 코드 참여, 목록, 멤버 (FR-U3).
 */
import { randomInt } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { auditLog, teamMembers, teams, users } from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { AppDeps, AppOptions } from '../app.js';
import { mapTeam } from './mappers.js';
import {
  assertEventReadable,
  badRequest,
  findEventBySlug,
  findUserTeamsInEvent,
} from './helpers.js';
import { requireAuth } from './auth.js';

const JOIN_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
export const JOIN_CODE_LENGTH = 8;

/**
 * M5 — 팀 크기/수 제한 기본값. 이벤트 설정 필드 없이 라우트 상수로 강제한다
 * (설정 주도 제한은 후속 — EventConfig 확장 필요).
 * - MAX_TEAM_MEMBERS: 팀 정원 (조인 시 정원 초과 409)
 * - MAX_CREATED_TEAMS_PER_USER_PER_EVENT: 사용자당 이벤트별 팀 생성 수 상한
 *   (다중 팀 양산 → 리더보드 그라인딩 완화; 개인전도 1~2개 팀면 충분)
 */
export const MAX_TEAM_MEMBERS = 12;
export const MAX_CREATED_TEAMS_PER_USER_PER_EVENT = 3;

/** 팀 이름 → kebab-case 슬러그 기본값 */
export function kebabCase(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'team';
}

/** 이벤트 내 슬러그 중복 시 -2, -3, ... 접미사 부여 */
export function uniqueTeamSlug(
  base: string,
  isTaken: (slug: string) => boolean,
  maxAttempts = 1000,
): string {
  for (let n = 0; n < maxAttempts; n++) {
    const candidate = n === 0 ? base : `${base}-${n + 1}`;
    if (!isTaken(candidate)) return candidate;
  }
  throw new Error(`could not generate unique slug from "${base}"`);
}

/** 8자 대문자 영숫자 조인 코드 — rand 주입 가능 (단위 테스트 결정성) */
export function generateJoinCode(
  rand: (max: number) => number = (max) => randomInt(max),
): string {
  let code = '';
  for (let i = 0; i < JOIN_CODE_LENGTH; i++) {
    code += JOIN_CODE_ALPHABET[rand(JOIN_CODE_ALPHABET.length)];
  }
  return code;
}

/** 중복 회피 재시도 포함 조인 코드 할당 (DB 유니크 검증) */
export async function createJoinCode(
  db: Db,
  generate: () => string = () => generateJoinCode(),
  maxAttempts = 10,
): Promise<string> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const code = generate();
    const existing = await db
      .select({ id: teams.id })
      .from(teams)
      .where(eq(teams.joinCode, code))
      .limit(1);
    if (existing.length === 0) return code;
  }
  throw new Error('could not generate unique join code');
}

const createTeamSchema = z.object({
  name: z.string().min(1).max(100),
});

const joinTeamSchema = z.object({
  joinCode: z.string().min(1).max(32).transform((s) => s.trim().toUpperCase()),
});

/** 팀 생성/조인/목록/멤버 조회 */
export function teamRoutes(deps: AppDeps, _options: AppOptions): FastifyPluginAsync {
  const { db } = deps;

  return async function teamPlugin(app: FastifyInstance) {
    // POST /api/events/:slug/teams
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/teams',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const parsed = createTeamSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const name = parsed.data.name;

        const existing = await db
          .select({ slug: teams.slug })
          .from(teams)
          .where(eq(teams.eventId, event.id));
        const taken = new Set(existing.map((r) => r.slug));
        const slug = uniqueTeamSlug(kebabCase(name), (s) => taken.has(s));
        const joinCode = await createJoinCode(db);

        let team;
        try {
          team = await db.transaction(async (tx) => {
            // M5 — 사용자당 이벤트별 팀 생성 수 상한 (리더보드 그라인딩 방지).
            // COUNT-then-INSERT 경합 방지 (보안 리뷰 지적 #3): 카운트와 INSERT를
            // 같은 트랜잭션에서 수행한다. 보안 리뷰(2차) 지적 #1 — read committed
            //에서는 카운트-인서트가 여전히 경합할 수므로 (event, user) 단위
            // 어드바이저 락으로 동시 생성을 직렬화한다 (트랜잭션 종료 시 자동 해제).
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(hashtext(${event.id} || ':' || ${user.id})::bigint)`,
            );
            const [{ createdCount }] = await tx
              .select({ createdCount: sql<number>`COUNT(*)::int` })
              .from(teams)
              .where(
                and(eq(teams.eventId, event.id), eq(teams.createdBy, user.id)),
              );
            if (createdCount >= MAX_CREATED_TEAMS_PER_USER_PER_EVENT) {
              throw app.httpErrors.conflict(
                `You have already created ${MAX_CREATED_TEAMS_PER_USER_PER_EVENT} teams in this event (join an existing team instead)`,
              );
            }
            const [t] = await tx
              .insert(teams)
              .values({
                eventId: event.id,
                slug,
                name,
                joinCode,
                createdBy: user.id,
              })
              .returning();
            await tx.insert(teamMembers).values({
              teamId: t.id,
              userId: user.id,
              role: 'captain',
            });
            return t;
          });
        } catch (err) {
          if ((err as { code?: string }).code === '23505') {
            throw app.httpErrors.conflict(
              'Team slug or join code conflict — retry the request',
            );
          }
          throw err;
        }

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'team.created',
          after: { teamId: team.id, slug: team.slug, name: team.name },
        });
        return reply.code(201).send(mapTeam(team, 1));
      },
    );

    // POST /api/events/:slug/teams/join
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/teams/join',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const parsed = joinTeamSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const code = parsed.data.joinCode;

        const team = await db.query.teams.findFirst({
          where: and(eq(teams.joinCode, code), eq(teams.eventId, event.id)),
        });
        if (!team) {
          throw app.httpErrors.notFound(`Join code not found in event "${event.slug}"`);
        }
        const existingMember = await db.query.teamMembers.findFirst({
          where: and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, user.id)),
        });
        if (existingMember) {
          throw app.httpErrors.conflict('Already a member of this team');
        }
        // M5 — 팀 정원 확인 (초과 시 조인 거부 409). COUNT-then-INSERT 경합
        // 방지 (보안 리뷰 지적 #3): 카운트와 INSERT를 같은 트랜잭션에서 수행해
        // 동시 조인이 정원을 초과하는 것을 좁힌다.
        const member = await db.transaction(async (tx) => {
          // 보안 리뷰(2차) 지적 #2: COUNT-then-INSERT 경합 방지 — 팀 행을
          // 잠가(FOR UPDATE) 같은 팀에 대한 동시 조인을 직렬화한다 (정원 초과 방지).
          await tx.execute(
            sql`SELECT id FROM teams WHERE id = ${team.id} FOR UPDATE`,
          );
          const [{ memberCount }] = await tx
            .select({ memberCount: sql<number>`COUNT(*)::int` })
            .from(teamMembers)
            .where(eq(teamMembers.teamId, team.id));
          if (memberCount >= MAX_TEAM_MEMBERS) {
            throw app.httpErrors.conflict(
              `Team is full (max ${MAX_TEAM_MEMBERS} members)`,
            );
          }
          const [m] = await tx
            .insert(teamMembers)
            .values({ teamId: team.id, userId: user.id, role: 'member' })
            .returning();
          return m;
        });

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'team.joined',
          after: { teamId: team.id, userId: member.userId, role: member.role },
        });
        return reply.code(201).send({
          team: mapTeam(team),
          member: {
            userId: member.userId,
            role: member.role,
            joinedAt: member.joinedAt.toISOString(),
          },
        });
      },
    );

    // GET /api/events/:slug/teams — memberCount 포함
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/teams',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404 (서브리지소트 공개 읽기 게이트)
        assertEventReadable(app, req.user, event);
        const rows = await db
          .select({
            team: teams,
            memberCount: sql<number>`(SELECT COUNT(*)::int FROM team_members tm WHERE tm.team_id = ${teams.id})`,
          })
          .from(teams)
          .where(eq(teams.eventId, event.id))
          .orderBy(asc(teams.createdAt));
        return { teams: rows.map((r) => mapTeam(r.team, r.memberCount)) };
      },
    );

    // GET /api/events/:slug/teams/:teamId/members
    app.get<{ Params: { slug: string; teamId: string } }>(
      '/events/:slug/teams/:teamId/members',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404
        assertEventReadable(app, req.user, event);
        const team = await db.query.teams.findFirst({
          where: and(eq(teams.id, req.params.teamId), eq(teams.eventId, event.id)),
        });
        if (!team) {
          throw app.httpErrors.notFound('Team not found in this event');
        }
        const rows = await db
          .select({ member: teamMembers, user: users })
          .from(teamMembers)
          .innerJoin(users, eq(teamMembers.userId, users.id))
          .where(eq(teamMembers.teamId, team.id))
          .orderBy(asc(teamMembers.joinedAt));
        // PII: 이메일은 organizer/admin 또는 이 팀의 멤버에게만 노출,
        // 그 외에는 displayName만
        const viewer = req.user;
        const isMemberOfTeam = viewer
          ? (
              await findUserTeamsInEvent(db, viewer.id, event.id)
            ).some((t) => t.team.id === team.id)
          : false;
        const showEmail =
          viewer !== null &&
          (viewer.role === 'organizer' ||
            viewer.role === 'admin' ||
            isMemberOfTeam);
        return {
          members: rows.map((r) => ({
            user: showEmail
              ? {
                  id: r.user.id,
                  displayName: r.user.displayName,
                  email: r.user.email,
                }
              : { id: r.user.id, displayName: r.user.displayName },
            role: r.member.role,
            joinedAt: r.member.joinedAt.toISOString(),
          })),
        };
      },
    );
  };
}