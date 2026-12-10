/**
 * 공지 API — 이벤트별 공지 생성(실시간 발행) + 목록 (FR-O2).
 */
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { announcements, auditLog } from '../db/schema.js';
import type { AppDeps, AppOptions } from '../app.js';
import { mapAnnouncement } from './mappers.js';
import {
  assertEventReadable,
  assertEventWriter,
  badRequest,
  findEventBySlug,
} from './helpers.js';
import { requireAuth } from './auth.js';

const createAnnouncementSchema = z.object({
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(50000),
  priority: z.enum(['info', 'important', 'urgent']).optional(),
});

/** 공지 생성(실시간 발행) + 목록 조회 */
export function announcementRoutes(
  deps: AppDeps,
  _options: AppOptions,
): FastifyPluginAsync {
  const { db, publisher } = deps;

  return async function announcementPlugin(app: FastifyInstance) {
    // POST /api/events/:slug/announcements — organizer/admin 또는 생성자
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/announcements',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const parsed = createAnnouncementSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        const [row] = await db
          .insert(announcements)
          .values({
            eventId: event.id,
            title: body.title,
            body: body.body,
            priority: body.priority ?? 'info',
            publishedAt: new Date(),
            createdBy: user.id,
          })
          .returning();
        const announcement = mapAnnouncement(row);

        await publisher.publishAnnouncement(event.slug, announcement);
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'announcement.published',
          after: { announcementId: announcement.id, title: announcement.title },
        });

        return reply.code(201).send(announcement);
      },
    );

    // GET /api/events/:slug/announcements — 공개 읽기 (관전 모드), 최신순
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/announcements',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404
        assertEventReadable(app, req.user, event);
        const rows = await db
          .select()
          .from(announcements)
          .where(eq(announcements.eventId, event.id))
          .orderBy(desc(announcements.publishedAt));
        return { announcements: rows.map(mapAnnouncement) };
      },
    );
  };
}