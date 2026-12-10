/**
 * 백업/복구 API (SHOULD #5 / FR-O5, M5 plan §3.3.2) — backupSnapshots 테이블.
 *
 * 스냅샷 payload = 이벤트 상태 JSON (schemaVersion 2 — H2):
 * {schemaVersion, kind, createdAt, event: {...}, challenges: [...],
 *  teams: [...], scoringEvents: [...], submissions: [...]}
 * — importEventJson(import.ts)이 소비하는 것과 동일한 형식이어서
 * restore는 멱등 재수입(import 코어 재사용)이다.
 *
 * 백업 범위 (H2 결정, 2026-12-11): 이벤트 스코프의 구조(event/challenges/
 * teams) + 채점 데이터(scoringEvents 원장 = ADR-004 진실 원천,
 * submissions 행)를 캡처한다. v1 백업(구조만)도 복원 가능 (추가 필드 —
 * 마이그레이션 분기 불요, SUPPORTED_BACKUP_SCHEMA_VERSIONS 참조).
 * 전체 DB DR(유저/감사/기타 테이블)은 별도: 호스트 수준 pg_dump 크론
 * (deploy/backup.sh, docs/operations.md — deploy 에이전트 소유).
 *
 * 스키마 컬럼 매핑: 계약의 notes → label, payloadRef/sizeBytes →
 * payload(jsonb, 인라인) + 응답 시 계산된 sizeBytes.
 */
import { asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { AppDeps } from '../app.js';
import {
  auditLog,
  backupSnapshots,
  challenges,
  scoringEvents,
  submissions,
  teams,
  type BackupSnapshotRow,
} from '../db/schema.js';
import {
  assertEventWriter,
  badRequest,
  findEventBySlug,
} from './helpers.js';
import { importEventJson } from './import.js';
import { requireRole } from './auth.js';

const backupBodySchema = z.object({
  label: z.string().min(1).max(200).optional(),
});

const restoreBodySchema = z.object({
  snapshotId: z.string().uuid(),
});

/** 스냅샷 행 → 목록/생성 응답 형태 (계산된 sizeBytes 포함) */
function mapSnapshot(row: BackupSnapshotRow) {
  return {
    id: row.id,
    eventId: row.eventId,
    label: row.label,
    schemaVersion: row.schemaVersion,
    sizeBytes: Buffer.byteLength(JSON.stringify(row.payload), 'utf8'),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    payload: row.payload,
  };
}

/**
 * 백업/복구 라우트 (모두 writer 권한: author/organizer/admin):
 * - POST /api/events/:slug/backup — 현재 이벤트 상태를 스냅샷 행으로 저장
 * - GET /api/events/:slug/backups — 스냅샷 목록 (최신순)
 * - POST /api/events/:slug/restore — 스냅샷을 타깃 이벤트에 멱등 재수입
 */
export function backupRoutes(deps: AppDeps): FastifyPluginAsync {
  const { db } = deps;

  return async function backupPlugin(app: FastifyInstance) {
    const writerGuard = requireRole(app, ['author', 'organizer', 'admin']);

    // POST /api/events/:slug/backup — 원클릭 스냅샷 (FR-O5)
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/backup',
      { preHandler: writerGuard },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        // M3/M-6(보안) — 이벤트 스코프 쓰기 권한 (역할 게이트와 결합)
        assertEventWriter(app, user, event);
        const parsed = backupBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) throw badRequest(app, parsed.error);

        // H2 — 구조(event/challenges/teams) + 채점 데이터(scoringEvents
        // 원장 + submissions 행)를 함께 캡처한다.
        const [challengeRows, teamRows, scoringEventRows, submissionRows] =
          await Promise.all([
            db
              .select()
              .from(challenges)
              .where(eq(challenges.eventId, event.id)),
            db.select().from(teams).where(eq(teams.eventId, event.id)),
            db
              .select()
              .from(scoringEvents)
              .where(eq(scoringEvents.eventId, event.id))
              .orderBy(asc(scoringEvents.id)),
            db
              .select()
              .from(submissions)
              .where(eq(submissions.eventId, event.id))
              .orderBy(asc(submissions.createdAt)),
          ]);

        const payload = {
          // H3 — v2: 구조 + 채점 데이터 (v1 페이로드도 import는 수용)
          schemaVersion: 2,
          kind: 'flagstorm.event.backup',
          createdAt: new Date().toISOString(),
          event: {
            slug: event.slug,
            name: event.name,
            description: event.description,
            modes: event.modes,
            config: event.config,
            scoringRules: event.scoringRules,
            defaultLocale: event.defaultLocale,
            eventDomain: event.eventDomain,
            startsAt: event.startsAt?.toISOString() ?? null,
            endsAt: event.endsAt?.toISOString() ?? null,
          },
          challenges: challengeRows.map((c) => ({
            slug: c.slug,
            title: c.title,
            description: c.description,
            category: c.category,
            points: c.points,
            sortOrder: c.sortOrder,
            status: c.status,
            config: c.config,
            // bundle 보존 — restore 시 서비스 번지(이미지/포트/헬스체크)가
            // 유실되지 않는다 (importChallengeSchema가 bundle을 수용).
            bundle: c.bundle,
          })),
          teams: teamRows.map((t) => ({
            slug: t.slug,
            name: t.name,
            joinCode: t.joinCode,
          })),
          // H2 — 채점 원장 (ADR-004 진실 원천). 멱등 키는 idempotencyKey
          // 자연 키로 복원 시 dedup된다 (원장 append-only 불변식 보존).
          scoringEvents: scoringEventRows.map((se) => ({
            idempotencyKey: se.idempotencyKey,
            teamId: se.teamId,
            type: se.type,
            source: se.source,
            pointsDelta: se.pointsDelta,
            subject: se.subject,
            createdAt: se.createdAt.toISOString(),
          })),
          // H2 — 제출 행 (팀별 결과/점수 이력). (teamId, challengeId,
          // idempotencyKey) 자연 키로 멱등 복원된다.
          submissions: submissionRows.map((s) => ({
            teamId: s.teamId,
            challengeId: s.challengeId,
            kind: s.kind,
            payload: s.payload,
            idempotencyKey: s.idempotencyKey,
            result: s.result,
            pointsAwarded: s.pointsAwarded,
            meta: s.meta,
            createdAt: s.createdAt.toISOString(),
          })),
        };

        const [row] = await db
          .insert(backupSnapshots)
          .values({
            eventId: event.id,
            label: parsed.data.label ?? null,
            schemaVersion: 1,
            payload,
            createdBy: user.id,
          })
          .returning();

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'backup.created',
          after: {
            snapshotId: row.id,
            label: row.label,
            challengeCount: challengeRows.length,
            teamCount: teamRows.length,
          },
        });

        return reply.code(201).send({ snapshot: mapSnapshot(row) });
      },
    );

    // GET /api/events/:slug/backups — 스냅샷 목록 (최신순)
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/backups',
      { preHandler: writerGuard },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M3/M-6(보안) — 이벤트 스코프 쓰기 권한
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const rows = await db
          .select()
          .from(backupSnapshots)
          .where(eq(backupSnapshots.eventId, event.id))
          .orderBy(desc(backupSnapshots.createdAt));
        return { snapshots: rows.map(mapSnapshot) };
      },
    );

    // POST /api/events/:slug/restore — 멱등 재수입 (importEventJson 코어)
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/restore',
      { preHandler: writerGuard },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        // M3/M-6(보안) — 이벤트 스코프 쓰기 권한
        assertEventWriter(app, user, event);
        const parsed = restoreBodySchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);

        const [snapshot] = await db
          .select()
          .from(backupSnapshots)
          .where(
            eq(backupSnapshots.id, parsed.data.snapshotId),
          );
        if (!snapshot || snapshot.eventId !== event.id) {
          throw app.httpErrors.notFound(
            `Snapshot not found for event: ${parsed.data.snapshotId}`,
          );
        }

        const result = await importEventJson(
          db,
          event,
          snapshot.payload,
          user.id,
        );

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'backup.restored',
          before: { snapshotId: snapshot.id, label: snapshot.label },
          after: {
            snapshotId: snapshot.id,
            imported: result.imported,
            updated: result.updated,
            skipped: result.skipped,
          },
        });

        return {
          snapshotId: snapshot.id,
          imported: result.imported,
          updated: result.updated,
          skipped: result.skipped,
          upserted: result.upserted,
          teamUpserts: result.teamUpserts,
          // H2 — 채점 데이터 복원 집계 (백업 v2)
          scoringEvents: result.scoringEvents,
          submissions: result.submissions,
        };
      },
    );
  };
}