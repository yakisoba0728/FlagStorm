/**
 * 라우트 모듈 공통 헬퍼 — 조회/검증 boilerplate 감소.
 */
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { events, teamMembers, teams, type EventRow, type TeamRow } from '../db/schema.js';
import type { Db } from '../db/client.js';

/** ZodError → 400 FastifyError (메시지에 필드 경로 포함) */
export function badRequest(app: FastifyInstance, error: z.ZodError) {
  return app.httpErrors.badRequest(
    error.issues
      .map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`)
      .join('; '),
  );
}

/** 슬러그로 이벤트를 조회하지 못하면 404 */
export async function findEventBySlug(
  db: Db,
  slug: string,
  app: FastifyInstance,
): Promise<EventRow> {
  const row = await db.query.events.findFirst({ where: eq(events.slug, slug) });
  if (!row) throw app.httpErrors.notFound(`Event not found: ${slug}`);
  return row;
}

/** 특정 이벤트에서 사용자의 팀 목록 (없으면 빈 배열) */
export async function findUserTeamsInEvent(
  db: Db,
  userId: string,
  eventId: string,
): Promise<Array<{ team: TeamRow; role: string }>> {
  return db
    .select({ team: teams, role: teamMembers.role })
    .from(teamMembers)
    .innerJoin(teams, eq(teamMembers.teamId, teams.id))
    .where(and(eq(teamMembers.userId, userId), eq(teams.eventId, eventId)));
}

/** 이벤트 쓰기 권한: organizer/admin 또는 이벤트 생성자 */
export function assertEventWriter(
  app: FastifyInstance,
  user: { id: string; role: string },
  event: { createdBy: string },
): void {
  const allowed =
    user.role === 'organizer' || user.role === 'admin' || event.createdBy === user.id;
  if (!allowed) {
    throw app.httpErrors.forbidden(
      'Requires organizer/admin role or event creator membership',
    );
  }
}