/**
 * 감사 로그 조회 API (MUST #4 / FR-O4) — 기존 auditLog 테이블을 읽는
 * 필터+페이지네이션 쿼리 엔드포인트.
 *
 * 스키마에 entityType/entityId 컬럼이 없으므로 계약 형태를 유지한다:
 * - entityType은 action의 접두어 (예: 'announcement.published' → 'announcement')
 * - entityId는 after/before 객체에서 첫 `*Id` 필드 (없으면 null)
 * 쓰기 측 액션 명명(rule: `도메인.동작`)은 기존 라우트들을 따른다.
 */
import { and, count, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { AppDeps } from '../app.js';
import { auditLog, type AuditLogRow } from '../db/schema.js';
import { findEventBySlug } from './helpers.js';
import { requireAuth } from './auth.js';

const auditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  /** actor 필터 — actor id 또는 표시 이름 부분 일치 (대소문자 무시) */
  actor: z.string().min(1).max(200).optional(),
  /** action 필터 — 부분 일치 (대소문자 무시), 예: 'announcement' */
  action: z.string().min(1).max(200).optional(),
});

/** 감사 행 → 계약 형태 엔트리 (entityType/entityId 파생) */
function toAuditEntry(row: AuditLogRow) {
  const action = row.action;
  const entityType = action.split('.')[0] ?? action;
  const pickEntityId = (obj: unknown): string | null => {
    if (!obj || typeof obj !== 'object') return null;
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      if (key.endsWith('Id') && typeof value === 'string') return value;
    }
    return null;
  };
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    actor: row.actor,
    action,
    entityType,
    entityId: pickEntityId(row.after) ?? pickEntityId(row.before),
    before: row.before,
    after: row.after,
  };
}

/**
 * 감사 로그 라우트:
 * - GET /api/events/:slug/audit — 인증 사용자 조회 가능 (FR-O4),
 *   최신순 페이지네이션 + actor/action 필터
 */
export function auditRoutes(deps: AppDeps): FastifyPluginAsync {
  const { db } = deps;

  return async function auditPlugin(app: FastifyInstance) {
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/audit',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const parsed = auditQuerySchema.safeParse(req.query);
        if (!parsed.success) {
          throw app.httpErrors.badRequest(
            parsed.error.issues
              .map((i) => `${i.path.join('.') || '(query)'}: ${i.message}`)
              .join('; '),
          );
        }
        const { limit, offset, actor, action } = parsed.data;

        const filters = [eq(auditLog.eventId, event.id)];
        if (actor) {
          filters.push(
            sql`(${auditLog.actor} ->> 'id' = ${actor} OR ${auditLog.actor} ->> 'name' ILIKE ${`%${actor}%`})`,
          );
        }
        if (action) {
          filters.push(sql`${auditLog.action} ILIKE ${`%${action}%`}`);
        }
        const where = and(...filters);

        const [rows, [{ total }]] = await Promise.all([
          db
            .select()
            .from(auditLog)
            .where(where)
            .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
            .limit(limit)
            .offset(offset),
          db
            .select({ total: count() })
            .from(auditLog)
            .where(where),
        ]);

        return {
          entries: rows.map(toAuditEntry),
          total: Number(total),
        };
      },
    );
  };
}