/**
 * 운영자 도구 API — 역할 승격(SHOULD #11) + 수동 점수 조정(MUST #3, ADR-004).
 *
 * 수동 점수 조정은 채점 원장에 ADMIN_ADJUSTMENT ScoringEvent(source: 'manual')로
 * 기록된다 — 가변 점수 컬럼이 아니라 원장 폴드 파생물(ADR-004). 멱등성 키는
 * `admin_adj:{teamId}:{eventId}:{hash(reason|clientKey)}`로 결정적이며,
 * 같은 키 재시도는 원장 dedup(LedgerStore.append)으로 새 행을 만들지 않는다.
 *
 * 역할 enum 주의: DB user_role은 player/author/organizer/admin이다.
 * API 계약의 'writer'는 'author'의 별칭으로 수용한다(transform).
 */
import { createHash } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { AppDeps } from '../app.js';
import {
  auditLog,
  scoringEvents,
  teams,
  users,
} from '../db/schema.js';
import { mapUser } from './mappers.js';
import {
  assertEventWriter,
  badRequest,
  findEventBySlug,
  persistAndPublishScoringEvents,
} from './helpers.js';
import { requireRole } from './auth.js';

const promoteRoleSchema = z.object({
  role: z
    .enum(['player', 'writer', 'organizer', 'admin'])
    .transform((r) => (r === 'writer' ? 'author' : r)),
});

const adjustScoreSchema = z.object({
  teamId: z.string().uuid(),
  points: z.number().int().min(-1_000_000).max(1_000_000),
  reason: z.string().min(3).max(500),
  /** 클라이언트 결정적 멱등 키 (미지정 시 reason 해시로 대체) */
  clientKey: z.string().min(1).max(100).optional(),
});

/** 결정적 멱등성 키 해시 — reason(+클라이언트 키)의 sha256 16자리 */
function adjustmentKeyHash(reason: string, clientKey?: string): string {
  return createHash('sha256')
    .update(`${reason}|${clientKey ?? ''}`)
    .digest('hex')
    .slice(0, 16);
}

/** 팀의 현재 총점 (원장 폴드) — submissions.ts의 teamTotal과 동일 규칙 */
async function teamBalance(
  db: AppDeps['db'],
  eventId: string,
  teamId: string,
): Promise<number> {
  const [{ total }] = await db
    .select({
      total: sql<number>`COALESCE(SUM(points_delta), 0)::int`,
    })
    .from(scoringEvents)
    .where(
      and(
        eq(scoringEvents.eventId, eventId),
        eq(scoringEvents.teamId, teamId),
      ),
    );
  return total;
}

/**
 * 운영자 도구 라우트 (admin-ui UserRoleManager가 의존):
 * - GET /api/admin/users — 전체 사용자 목록 (organizer/admin)
 * - PATCH /api/admin/users/:userId — 글로벌 역할 승격 (organizer/admin)
 * - POST /api/events/:slug/admin/adjust-score — 수동 점수 조정 (author/organizer/admin)
 */
export function adminRoutes(deps: AppDeps): FastifyPluginAsync {
  // 점수 조정 파이프라인은 H1 공통 헬퍼(persistAndPublishScoringEvents)가
  // deps의 ledger/leaderboard/publisher를 직접 소비한다.
  const { db } = deps;

  return async function adminPlugin(app: FastifyInstance) {
    // GET /api/admin/users — 사용자 목록 (역할 관리 UI용).
    // 이메일(PII) 포함 — organizer/admin 전용. 생성일 오름차순 (안정적 목록).
    app.get('/admin/users', { preHandler: requireRole(app, ['organizer', 'admin']) }, async () => {
      const rows = await db.select().from(users).orderBy(asc(users.createdAt));
      return { users: rows.map(mapUser) };
    });

    // PATCH /api/admin/users/:userId — 역할 승격 (SHOULD #11)
    // 응답: {user} 래핑 (프론트 adminClient.updateUserRole가 res.user 언랩).
    // 감사 기록: user.role_changed (before/after 역할)
    app.patch<{ Params: { userId: string } }>(
      '/admin/users/:userId',
      { preHandler: requireRole(app, ['organizer', 'admin']) },
      async (req) => {
        const parsed = promoteRoleSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const { role } = parsed.data;

        const [before] = await db
          .select()
          .from(users)
          .where(eq(users.id, req.params.userId));
        if (!before) {
          throw app.httpErrors.notFound(`User not found: ${req.params.userId}`);
        }

        const [row] = await db
          .update(users)
          .set({ role, updatedAt: new Date() })
          .where(eq(users.id, req.params.userId))
          .returning();

        await db.insert(auditLog).values({
          eventId: null,
          actor: {
            type: 'user',
            id: req.user?.id ?? 'unknown',
            name: req.user?.displayName ?? 'unknown',
          },
          action: 'user.role_changed',
          before: { userId: before.id, role: before.role },
          after: { userId: row.id, role: row.role },
        });

        return { user: mapUser(row) };
      },
    );

    // POST /api/events/:slug/admin/adjust-score — 수동 점수 조정 (MUST #3)
    // ADMIN_ADJUSTMENT 원장 이벤트(source: manual) + 리더보드 반영 + 감사 기록.
    // 멱등: 같은 (team, event, reason/clientKey) 재시도는 원장 dedup으로
    // 새 행 없이 동일 이벤트를 반환한다 (ADR-004).
    // M3/M-6(보안): 역할 게이트 외에 이벤트 스코프 쓰기 권한도 검사한다 —
    // 임의 author가 아무 이벤트나 조정하지 못하도록 (assertEventWriter:
    // organizer/admin 또는 이벤트 생성자).
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/admin/adjust-score',
      { preHandler: requireRole(app, ['author', 'organizer', 'admin']) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const parsed = adjustScoreSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        const [team] = await db
          .select()
          .from(teams)
          .where(and(eq(teams.id, body.teamId), eq(teams.eventId, event.id)));
        if (!team) {
          throw app.httpErrors.notFound(
            `Team not found in event: ${body.teamId}`,
          );
        }

        const idempotencyKey = `admin_adj:${team.id}:${event.id}:${adjustmentKeyHash(body.reason, body.clientKey)}`;
        // H1 공통 헬퍼 — 원장 append(멱등) → 리더보드 반영 → 발행 배칭
        // (ledger.append는 공유 엔티티(ScoringEvent)를 반환한다).
        const persisted = await persistAndPublishScoringEvents(
          deps,
          event.id,
          event.slug,
          [
            {
              eventId: event.id,
              teamId: team.id,
              type: 'ADMIN_ADJUSTMENT',
              source: 'manual',
              pointsDelta: Math.trunc(body.points),
              idempotencyKey,
              subject: {
                reason: body.reason,
                ...(body.clientKey ? { clientKey: body.clientKey } : {}),
                adjustedBy: user.id,
              },
            },
          ],
        );
        const adjustment = persisted[0];

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'admin.score_adjusted',
          after: {
            teamId: team.id,
            points: adjustment.pointsDelta,
            reason: body.reason,
            scoringEventId: adjustment.id,
          },
        });

        return {
          event: adjustment,
          teamBalance: await teamBalance(db, event.id, team.id),
        };
      },
    );
  };
}