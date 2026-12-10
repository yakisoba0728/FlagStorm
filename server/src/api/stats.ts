/**
 * 운영 대시보드 통계 API (SHOULD #7 / FR-O3) — 이벤트 스코프 집계.
 *
 * 반환 계약:
 * {
 *   submissionIntensity: [{bucket, count}]        — 시간당 제출 강도 (ISO 시간 버킷)
 *   solveRate: {
 *     overall: number,                            — 전체 solves/attempts (0..1)
 *     byChallenge: [{challengeId, title, attempts, solves, rate}]
 *   },
 *   categoryDistribution: [{category, challengeCount, solveCount}]
 * }
 *
 * 집계를 submissions/challenges에서 단일 패스로 계산한다 (해당 이벤트의
 * 행만 스캔 — 이벤트 스코프 인덱스 활용). solve는 result='correct' 제출 기준.
 */
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { AppDeps } from '../app.js';
import { challenges, submissions } from '../db/schema.js';
import { assertEventReadable, findEventBySlug } from './helpers.js';
import { requireAuth } from './auth.js';

/**
 * 통계 라우트:
 * - GET /api/events/:slug/stats — 인증 사용자 조회 가능 (대시보드 백엔드)
 */
export function statsRoutes(deps: AppDeps): FastifyPluginAsync {
  const { db } = deps;

  return async function statsPlugin(app: FastifyInstance) {
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/stats',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트 통계는 비라이터에게 404 (서브리지소트 공개 읽기 게이트)
        assertEventReadable(app, req.user, event);

        // 1. 제출 강도 — 시간당 버킷 (date_trunc hour, 오름차순).
        // 버킷 라벨은 SQL에서 ISO-8601 문자열로 포맷한다 (raw sql 결과의
        // JS 타입 매핑에 의존하지 않고 결정적 문자열을 얻는다).
        const hourBucket = sql`date_trunc('hour', ${submissions.createdAt})`;
        const intensityRows = await db
          .select({
            bucket: sql<string>`to_char(${hourBucket}, 'YYYY-MM-DD"T"HH24:00:00"Z"')`,
            count: sql<number>`COUNT(*)::int`,
          })
          .from(submissions)
          .where(eq(submissions.eventId, event.id))
          .groupBy(hourBucket)
          .orderBy(hourBucket);

        // 2. 문제별 시도/풀이 — submissions GROUP BY challenge
        const perChallengeRows = await db
          .select({
            challengeId: submissions.challengeId,
            attempts: sql<number>`COUNT(*)::int`,
            solves: sql<number>`COUNT(*) FILTER (WHERE ${submissions.result} = 'correct')::int`,
          })
          .from(submissions)
          .where(eq(submissions.eventId, event.id))
          .groupBy(submissions.challengeId);

        // 문제 메타 (title 매핑 + 카테고리 분포의 challengeCount)
        const challengeRows = await db
          .select({
            id: challenges.id,
            title: challenges.title,
            category: challenges.category,
          })
          .from(challenges)
          .where(eq(challenges.eventId, event.id));
        const titleById = new Map(challengeRows.map((c) => [c.id, c.title]));

        const byChallenge = perChallengeRows.map((r) => ({
          challengeId: r.challengeId,
          title: titleById.get(r.challengeId) ?? r.challengeId,
          attempts: r.attempts,
          solves: r.solves,
          rate: r.attempts > 0 ? r.solves / r.attempts : 0,
        }));

        const totalAttempts = byChallenge.reduce((s, c) => s + c.attempts, 0);
        const totalSolves = byChallenge.reduce((s, c) => s + c.solves, 0);

        // 3. 카테고리 분포 — 문제 수 + 카테고리별 독립 풀이 팀 수
        const categoryRows = await db
          .select({
            category: challenges.category,
            challengeCount: sql<number>`COUNT(DISTINCT ${challenges.id})::int`,
            solveCount: sql<number>`COUNT(DISTINCT ${submissions.teamId}) FILTER (WHERE ${submissions.result} = 'correct')::int`,
          })
          .from(challenges)
          .leftJoin(
            submissions,
            eq(submissions.challengeId, challenges.id),
          )
          .where(eq(challenges.eventId, event.id))
          .groupBy(challenges.category)
          .orderBy(challenges.category);

        return {
          submissionIntensity: intensityRows.map((r) => ({
            bucket: r.bucket,
            count: r.count,
          })),
          solveRate: {
            overall: totalAttempts > 0 ? totalSolves / totalAttempts : 0,
            byChallenge,
          },
          categoryDistribution: categoryRows.map((r) => ({
            category: r.category,
            challengeCount: r.challengeCount,
            solveCount: r.solveCount,
          })),
        };
      },
    );
  };
}