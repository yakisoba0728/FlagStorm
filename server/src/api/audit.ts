/**
 * 감사 로그 조회 API (MUST #4 / FR-O4) — 기존 auditLog 테이블을 읽는
 * 필터+페이지네이션 쿼리 엔드포인트.
 *
 * 접근 제어 (보안 라운드3 픽스): 감사 데이터는 운영 조치 전체를 담므로
 * organizer/admin 전용이다 (전체 인증 사용자 노출은 과다 — MEDIUM).
 *
 * 스키마에 entityType/entityId 컬럼이 없으므로 계약 형태를 유지한다:
 * - entityType은 action의 접두어 (예: 'announcement.published' → 'announcement')
 * - entityId는 after/before 객체에서 첫 `*Id` 필드 (없으면 null)
 * - actor는 문자열로 정규화 (jsonb 객체{type,id,name} → 이름 또는 id —
 *   프론트 AuditLogViewer가 ReactNode로 렌더하므로 객체면 React 크래시)
 * 쓰기 측 액션 명명(rule: `도메인.동작`)은 기존 라우트들을 따른다.
 */
import { and, count, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { AppDeps } from '../app.js';
import { auditLog, type AuditLogRow } from '../db/schema.js';
import { findEventBySlug } from './helpers.js';
import { requireRole } from './auth.js';

const auditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  /** actor 필터 — actor id 또는 표시 이름 부분 일치 (대소문자 무시) */
  actor: z.string().min(1).max(200).optional(),
  /** action 필터 — 부분 일치 (대소문자 무시), 예: 'announcement' */
  action: z.string().min(1).max(200).optional(),
});

/**
 * actor jsonb를 표시 문자열로 정규화 (보안 라운드3 픽스 #3).
 * DB 저장 형태는 {type, id, name} 객체지만 프론트(AuditEntry.actor: string)는
 * 문자열을 기대한다 — 객체를 그대로 보내면 React가 "Objects are not valid
 * as a React child"로 크래시한다. 우선순위는 이름 > id > 'unknown'.
 */
function actorToString(actor: unknown): string {
  if (actor && typeof actor === 'object') {
    const a = actor as { name?: unknown; id?: unknown };
    if (typeof a.name === 'string' && a.name) return a.name;
    if (typeof a.id === 'string' && a.id) return a.id;
    return 'unknown';
  }
  if (actor === null || actor === undefined) return 'unknown';
  return String(actor);
}

/** 감사 행 → 계약 형태 엔트리 (entityType/entityId 파생, actor 문자열 정규화) */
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
    actor: actorToString(row.actor),
    action,
    entityType,
    entityId: pickEntityId(row.after) ?? pickEntityId(row.before),
    before: row.before,
    after: row.after,
  };
}

/**
 * 감사 로그 라우트:
 * - GET /api/events/:slug/audit — organizer/admin 전용 (FR-O4),
 *   최신순 페이지네이션 + actor/action 필터
 */
export function auditRoutes(deps: AppDeps): FastifyPluginAsync {
  const { db } = deps;

  return async function auditPlugin(app: FastifyInstance) {
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/audit',
      { preHandler: requireRole(app, ['organizer', 'admin']) },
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