/**
 * Training/Education API — 학습 경로, 진행률, XP/레벨, 배지, 진행 내보내기
 * (FR-T1..T5).
 *
 * 패턴은 services.ts를 따른다: zod 검증 → 인증 가드(requireAuth/requireRole)
 * → 이벤트 쓰기 권한(assertEventWriter) 또는 자기 스코프 → 감사 로그(auditLog).
 *
 * 설계 (docs/05-m5-plan.md §3.2):
 * - 학습 경로는 events.config.training.paths JSONB에 저장된다 (신규 테이블
 *   절감 — 경로는 이벤트 콘텐츠).
 * - 진행률/XP/배지는 사용자 스코프 테이블(training_progress, badges,
 *   user_badges — 프로퍼즈 스키마, m5-types.ts 로컬 정의).
 * - XP는 감쇠 없음(FR-T5): 단조 증가. 레벨은 총 XP에서 파생(저장 안 함).
 * - 배지 부여는 멱등: evaluateBadges 순수 평가 후 user_badges의
 *   unique(user_id, badge_id)로 중복 부여 차단.
 * - 연습 격리(FR-T5): training 이벤트는 자기 이벤트별 리더보드 키를 가지며
 *   크로스 이벤트 집계에서 제외된다(excludeFromAggregate 기본 true) —
 *   집계 쿼리 구현체는 스트림 B/D 소유, 이 파일은 설정 플래그만 노출한다.
 *
 * [스키마 의존 — Wave 2 통합 시]
 * - 신규 테이블: training_progress, badges, user_badges (m5-types.ts의 로컬
 *   Drizzle 정의 → schema.ts로 프로모션).
 */
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { auditLog, challenges, events, users } from '../db/schema.js';
import type { AppDeps } from '../app.js';
import {
  assertEventReadable,
  assertEventWriter,
  badRequest,
  findEventBySlug,
  isSubmittableStatus,
  rateLimitHit,
} from './helpers.js';
import { requireAuth, requireRole } from './auth.js';
import {
  DEFAULT_LEVEL_THRESHOLDS,
  deriveLevel,
  evaluateBadges,
  evaluateSolutionReveal,
  filterNewBadges,
  nextProgressStatus,
  revealXpForPath,
  serializeTrainingProgressCsv,
  serializeTrainingProgressJson,
  solveXpForPath,
  trainingPathSchema,
  type TrainingExportRow,
} from '../engines/training.js';
import type {
  BadgeDefinitionView,
  TrainingEventConfig,
  TrainingPath,
  TrainingProgressStatus,
  TrainingProgressView,
  UserBadgeView,
} from './m5-types.js';
import { badges as badgesTable, trainingProgress, userBadges } from './m5-types.js';

// ─────────────────────────────────────────────
// 의존성 (AppDeps 재사용 — 추가 의존 없음)
// ─────────────────────────────────────────────

/** training 라우트가 소비하는 의존성 — AppDeps 그대로 */
export type TrainingDeps = AppDeps;

/**
 * training advance 사용자당 분당 레이트 리밋 기본값 (보안 리뷰 M-2 —
 * submissions/services의 기본 60/분 패턴 준용). 이벤트 설정
 * training.rateLimits.advancesPerMinPerUser로 오버라이드 가능.
 */
const DEFAULT_TRAINING_ADVANCES_PER_MIN = 60;

// ─────────────────────────────────────────────
// Zod 스키마 (요청 본문)
// ─────────────────────────────────────────────

/** POST /training/progress/:pathSlug/advance 본문 */
const advanceSchema = z.object({
  challengeId: z.string().uuid(),
  /** 시도/솔브/정답 공개 — 진행률 상태 머신 이벤트 */
  outcome: z.enum(['attempt', 'solve', 'reveal']),
  /**
   * 이벤트 슬러그 — 필수 (보안 리뷰 M-2: 이벤트 스코핑 앵커).
   * 문제 조회/상태 게이트/학습 경로 해석이 모두 이 이벤트로 스코프된다.
   */
  eventSlug: z.string().min(1).max(100),
});

/** GET /training/export 쿼리 */
const exportQuerySchema = z.object({
  format: z.enum(['csv', 'json']).default('csv'),
});

// ─────────────────────────────────────────────
// 헬퍼
// ─────────────────────────────────────────────

/** 이벤트 설정에서 training 섹션 추출 (없으면 기본) */
function getTrainingSection(config: unknown): Partial<TrainingEventConfig> {
  return (config as { training?: Partial<TrainingEventConfig> } | null)?.training ?? {};
}

/** 진행률 행 → 뷰 (날짜 ISO 변환) */
function mapProgressRow(row: typeof trainingProgress.$inferSelect): TrainingProgressView {
  return {
    userId: row.userId,
    pathSlug: row.pathSlug,
    challengeId: row.challengeId,
    status: row.status as TrainingProgressStatus,
    attempts: row.attempts,
    xpAwarded: row.xpAwarded,
    revealedAt: row.revealedAt ? row.revealedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** 배지 행 → 뷰 */
function mapBadgeRow(row: typeof badgesTable.$inferSelect): BadgeDefinitionView {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    icon: row.icon,
    category: row.category,
    criteria: row.criteria as Record<string, unknown>,
    eventId: row.eventId,
  };
}

/** 사용자 배지 행 → 뷰 */
function mapUserBadgeRow(row: typeof userBadges.$inferSelect): UserBadgeView {
  return {
    userId: row.userId,
    badgeId: row.badgeId,
    earnedAt: row.earnedAt.toISOString(),
  };
}

/**
 * 배지 평가용 사용자 상태 구성 — 진행률 행 + 카테고리join 결과에서.
 * path_completed 기준의 totalChallenges는 이벤트 설정 paths에서 (가능하면)
 * 읽고, 없으면 진행률 행의 서로 다른 문제 수로 근사한다.
 */
async function buildBadgeState(
  db: AppDeps['db'],
  userId: string,
  paths?: TrainingPath[],
) {
  const rows = await db
    .select()
    .from(trainingProgress)
    .where(eq(trainingProgress.userId, userId));
  const totalXp = rows.reduce((sum, r) => sum + r.xpAwarded, 0);

  // 경로별 진행 — 설정 paths가 있으면 정확률, 없으면 행 근사
  const pathStats = new Map<string, { solvedCount: number; totalChallenges: number }>();
  for (const r of rows) {
    const cur = pathStats.get(r.pathSlug) ?? { solvedCount: 0, totalChallenges: 0 };
    if (r.status === 'solved' || r.status === 'revealed') cur.solvedCount += 1;
    pathStats.set(r.pathSlug, cur);
  }
  if (paths) {
    for (const p of paths) {
      const cur = pathStats.get(p.slug) ?? { solvedCount: 0, totalChallenges: 0 };
      cur.totalChallenges = p.challenges.length;
      pathStats.set(p.slug, cur);
    }
  }

  // 카테고리별 솔브 수 — 진행률 행의 challengeId 조인
  const solvedRows = rows.filter(
    (r) => r.status === 'solved' || r.status === 'revealed',
  );
  const categoriesSolved: Record<string, number> = {};
  if (solvedRows.length > 0) {
    const chalRows = await db
      .select({ id: challenges.id, category: challenges.category })
      .from(challenges)
      .where(
        sql`${challenges.id} IN (${sql.join(
          solvedRows.map((r) => sql`${r.challengeId}`),
          sql`, `,
        )})`,
      );
    const catById = new Map(chalRows.map((c) => [c.id, c.category]));
    for (const r of solvedRows) {
      const cat = catById.get(r.challengeId) ?? 'uncategorized';
      categoriesSolved[cat] = (categoriesSolved[cat] ?? 0) + 1;
    }
  }

  return {
    totalXp,
    paths: [...pathStats.entries()].map(([pathSlug, s]) => ({
      pathSlug,
      solvedCount: s.solvedCount,
      totalChallenges: s.totalChallenges,
    })),
    categoriesSolved,
  };
}

/** 사용자 배지 부여 (멱등 — 이미 획득한 배지는 건너뛴다). 신규 부여 목록 반환. */
async function awardNewBadges(
  db: AppDeps['db'],
  userId: string,
  /** 감사 로그 actor 이름 (FR-O4 actor 귀속 — 미지정 시 userId 대체) */
  displayName?: string,
): Promise<UserBadgeView[]> {
  const catalogRows = await db.select().from(badgesTable);
  const catalog = catalogRows.map(mapBadgeRow);
  const state = await buildBadgeState(db, userId);
  const candidates = evaluateBadges(state, catalog);

  const earnedRows = await db
    .select()
    .from(userBadges)
    .where(eq(userBadges.userId, userId));
  const fresh = filterNewBadges(
    candidates,
    earnedRows.map((r) => r.badgeId),
  );
  const awarded: UserBadgeView[] = [];
  for (const c of fresh) {
    // 멱등 부여 — 동시 부여 경합은 unique(user_id, badge_id)가 흡수
    const [row] = await db
      .insert(userBadges)
      .values({ userId, badgeId: c.badgeId })
      .onConflictDoNothing()
      .returning();
    if (row) {
      awarded.push(mapUserBadgeRow(row));
      await db.insert(auditLog).values({
        eventId: null,
        actor: { type: 'user', id: userId, name: displayName ?? userId },
        action: 'training.badge.earned',
        after: { userId, badgeId: c.badgeId, badgeSlug: c.slug, reason: c.reason },
      });
    }
  }
  return awarded;
}

// ─────────────────────────────────────────────
// 라우트 플러그인
// ─────────────────────────────────────────────

/**
 * Training 라우트 — services.ts와 동일한 플러그인 팩토리 패턴.
 * 등록: `app.register(trainingRoutes(deps), { prefix: '/api' })`
 * (편의 래퍼: registerTrainingRoutes).
 */
export function trainingRoutes(deps: TrainingDeps): FastifyPluginAsync {
  const { db } = deps;

  return async function trainingPlugin(app: FastifyInstance) {
    /**
     * GET /api/events/:slug/training/paths — 학습 경로 목록 (FR-T3).
     * events.config.training.paths JSONB에서 읽고 zod 검증한다.
     * 유효하지 않은 경로는 제외된다 (설정 오류가 목록 전체를 깨지 않음).
     */
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/training/paths',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404 (서브리지소트 공개 읽기 게이트)
        assertEventReadable(app, req.user, event);
        const section = getTrainingSection(event.config);
        const raw = Array.isArray(section.paths) ? section.paths : [];
        const paths: TrainingPath[] = [];
        for (const p of raw) {
          const parsed = trainingPathSchema.safeParse(p);
          if (parsed.success) paths.push(parsed.data);
        }
        return { paths };
      },
    );

    /**
     * POST /api/events/:slug/training/paths — 경로 upsert (FR-T3).
     * 같은 slug의 경로가 있으면 교체, 없으면 추가. 이벤트 설정만 갱신
     * (신규 테이블 없음 — §3.2.2 결정).
     */
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/training/paths',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const parsed = trainingPathSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const path = parsed.data;

        const section = getTrainingSection(event.config);
        const existing = Array.isArray(section.paths) ? section.paths : [];
        const idx = existing.findIndex(
          (p: TrainingPath) => p && typeof p === 'object' && p.slug === path.slug,
        );
        const paths =
          idx >= 0
            ? [...existing.slice(0, idx), path, ...existing.slice(idx + 1)]
            : [...existing, path];

        const [updated] = await db
          .update(events)
          .set({
            config: {
              ...(event.config as Record<string, unknown>),
              training: { ...section, paths },
            },
            updatedAt: new Date(),
          })
          .where(eq(events.id, event.id))
          .returning();

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'training.path.upserted',
          before: { pathSlugs: existing.map((p: TrainingPath) => p?.slug ?? null) },
          after: { pathSlug: path.slug, difficulty: path.difficulty },
        });
        return { path, paths };
      },
    );

    /**
     * GET /api/training/progress — 자기 진행률 + XP + 레벨 + 배지 (FR-T1/T4).
     * XP는 사용자 스코프 합(전 이벤트), 레벨은 기본 커브에서 파생.
     */
    app.get(
      '/training/progress',
      { preHandler: requireAuth(app) },
      async (req) => {
        const user = req.user!;
        const rows = await db
          .select()
          .from(trainingProgress)
          .where(eq(trainingProgress.userId, user.id));
        const xpTotal = rows.reduce((sum, r) => sum + r.xpAwarded, 0);
        const level = deriveLevel(xpTotal, { levelThresholds: [...DEFAULT_LEVEL_THRESHOLDS] });
        const earned = await db
          .select()
          .from(userBadges)
          .where(eq(userBadges.userId, user.id));
        return {
          rows: rows.map(mapProgressRow),
          xpTotal,
          level,
          badges: earned.map(mapUserBadgeRow),
        };
      },
    );

    /**
     * POST /api/training/progress/:pathSlug/advance — 시도/솔브/공개 기록
     * (FR-T1/T5). XP 규칙:
     * - attempt: 시도 횟수 +1 (XP 변화 없음)
     * - solve: 문제 점수(FR-T5 감쇠 없음) 또는 경로 xpPolicy.solveXp
     * - reveal: 문제 점수의 50% 또는 경로 xpPolicy.revealXp —
     *   evaluateSolutionReveal 게이트 통과 시에만 지급
     * 배지는 부여 후 신규 획득 배지를 반환한다 (멱등).
     *
     * 보안 리뷰 M-2 (scoping/authz) — 서버측 검증:
     * - 이벤트 스코핑: eventSlug 필수, challengeId는 이벤트 스코프 쿼리로
     *   조회 (크로스 이벤트 문제 주입 차단).
     * - 상태 게이트: published/live에서만 진행 기록 허용 (다른 채점 엔드포인트와 동일).
     * - 경로 멤버십: challengeId가 해결된 학습 경로의 challenges에 있을 때만
     *   XP 지급 (임의 문제에 대한 XP 그라인딩 차단).
     * - 레이트 리밋: 사용자당 분당 N회 (submissions.ts Redis 패턴 —
     *   이벤트 설정 training.rateLimits.advancesPerMinPerUser로 오버라이드).
     * - 솔브 증거(evidence of solve) 결정: FR-T1은 "순위/랭킹 없이" 진행 추적을,
     *   FR-T2는 "점수 영향 없음" 연습 시도를 규정한다 — XP는 경쟁 리더보드에
     *   공급되지 않는 게이미피케이션 계층이므로 검증된 제출 행(verified
     *   submission)을 요구하지 않고 클라이언트 선언 outcome을 신뢰한다.
     *   남용은 위 서버측 검증(스코핑/게이팅/멤버십/레이트 리밋)으로 차단하며,
     *   멱등성은 복합 PK upsert가 확보한다 (ADR-004 — XP는 상태 전이 시에만
     *   지급되므로 재전송/replay에도 단조 증가가 유지된다).
     *   전체 신뢰 결정 근거는 ADR-005(docs/decisions.md): 상태 머신이 문제당
     *   XP를 1회씩만 지급(solve 전이 1회 + reveal 전이 1회, 재전송 무급)하여
     *   사용자별 이벤트 XP 상한을 경로 구성 XP 합으로 한정한다.
     */
    app.post<{ Params: { pathSlug: string } }>(
      '/training/progress/:pathSlug/advance',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const user = req.user!;
        const pathSlug = req.params.pathSlug;
        if (!/^[a-z0-9][a-z0-9-]*$/.test(pathSlug)) {
          throw app.httpErrors.badRequest(
            'pathSlug must be lowercase alphanumeric with dashes',
          );
        }
        const parsed = advanceSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        // 이벤트 조회 (스코핑/게이팅의 앵커) — 없으면 404
        const event = await findEventBySlug(db, body.eventSlug, app);

        // 상태 게이트 — 다른 채점 엔드포인트와 동일 규칙 (M2 통합:
        // helpers.ts isSubmittableStatus — published/live)
        if (!isSubmittableStatus(event.status)) {
          throw app.httpErrors.conflict(
            `Training progress can only be recorded when the event is published or live (current: ${event.status})`,
          );
        }

        // 사용자당 레이트 리밋 (M-2 — H2 공통 헬퍼 rateLimitHit: INCR +
        // EXPIRE 60s, 초과 시 429 + Retry-After + 감사). XP가 사용자 단위이므로
        // 팀이 아닌 사용자 스코프 키를 사용한다.
        const trainingSection = getTrainingSection(event.config);
        const rlLimit =
          trainingSection.rateLimits?.advancesPerMinPerUser ??
          DEFAULT_TRAINING_ADVANCES_PER_MIN;
        const rlKey = `rl:${event.id}:user:${user.id}:training`;
        const rl = await rateLimitHit(deps.redis, rlKey, rlLimit);
        if (!rl.allowed) {
          await db.insert(auditLog).values({
            eventId: event.id,
            actor: { type: 'user', id: user.id, name: user.displayName },
            action: 'training.rate_limited',
            after: { userId: user.id, pathSlug, count: rl.count, limit: rlLimit },
          });
          reply.header('Retry-After', String(rl.retryAfterSec));
          throw app.httpErrors.tooManyRequests(
            'Training progress rate limit exceeded',
          );
        }

        // 문제 확인 — 이벤트 스코프 (XP 기본값 = 문제 점수)
        const [challenge] = await db
          .select()
          .from(challenges)
          .where(
            and(
              eq(challenges.id, body.challengeId),
              eq(challenges.eventId, event.id),
            ),
          );
        if (!challenge) {
          throw app.httpErrors.notFound(
            `Challenge not found in event ${body.eventSlug}: ${body.challengeId}`,
          );
        }

        // 경로 설정 해석 (필수 — xpPolicy/게이팅 정책/멤버십 검증의 근거)
        const rawPaths = Array.isArray(trainingSection.paths)
          ? trainingSection.paths
          : [];
        const foundPath = rawPaths.find(
          (p: TrainingPath) => p && typeof p === 'object' && p.slug === pathSlug,
        );
        if (!foundPath) {
          throw app.httpErrors.notFound(
            `Training path not found in event ${body.eventSlug}: ${pathSlug}`,
          );
        }
        const validatedPath = trainingPathSchema.safeParse(foundPath);
        if (!validatedPath.success) {
          throw app.httpErrors.unprocessableEntity(
            `Training path config is invalid: ${pathSlug}`,
          );
        }
        const path = validatedPath.data;

        // 경로 멤버십 — 문제가 학습 경로에 속할 때만 진행/XP 인정
        if (!path.challenges.some((c) => c.challengeId === body.challengeId)) {
          throw app.httpErrors.unprocessableEntity(
            `Challenge ${body.challengeId} is not part of training path ${pathSlug}`,
          );
        }

        // 현재 행 (없으면 not_started로 생성 가정)
        const [existing] = await db
          .select()
          .from(trainingProgress)
          .where(
            and(
              eq(trainingProgress.userId, user.id),
              eq(trainingProgress.pathSlug, pathSlug),
              eq(trainingProgress.challengeId, body.challengeId),
            ),
          );
        const currentStatus: TrainingProgressStatus =
          (existing?.status as TrainingProgressStatus | undefined) ?? 'not_started';
        const currentAttempts = existing?.attempts ?? 0;
        let xpAwarded = existing?.xpAwarded ?? 0;
        let revealedAt = existing?.revealedAt ?? null;

        // 상태 머신 + XP (감쇠 없음 — FR-T5)
        let nextStatus: TrainingProgressStatus;
        let attempts = currentAttempts;
        if (body.outcome === 'attempt') {
          attempts = currentAttempts + 1;
          nextStatus = nextProgressStatus(currentStatus, 'attempt');
        } else if (body.outcome === 'solve') {
          nextStatus = nextProgressStatus(currentStatus, 'solve');
          if (
            currentStatus !== 'solved' &&
            currentStatus !== 'revealed' &&
            nextStatus === 'solved'
          ) {
            xpAwarded += solveXpForPath(challenge.points, path);
          }
          attempts = Math.max(currentAttempts, 1);
        } else {
          // reveal — 게이팅 정책 평가 (경로 config의 solutionReveal 또는 기본)
          const item = path.challenges.find((c) => c.challengeId === body.challengeId);
          const policy = item?.solutionReveal ?? { type: 'after_solve' as const };
          const gate = evaluateSolutionReveal({
            policy,
            status: currentStatus,
            attempts: currentAttempts,
          });
          if (!gate.revealed) {
            throw app.httpErrors.conflict(
              `Solution reveal not allowed yet: ${gate.reason}`,
            );
          }
          nextStatus = 'revealed';
          if (currentStatus !== 'revealed') {
            xpAwarded += revealXpForPath(challenge.points, path);
            revealedAt = new Date();
          }
        }

        // upsert (복합 PK user+path+challenge — 멱등)
        const [row] = await db
          .insert(trainingProgress)
          .values({
            userId: user.id,
            pathSlug,
            challengeId: body.challengeId,
            status: nextStatus,
            attempts,
            xpAwarded,
            revealedAt,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [
              trainingProgress.userId,
              trainingProgress.pathSlug,
              trainingProgress.challengeId,
            ],
            set: {
              status: nextStatus,
              attempts,
              xpAwarded,
              revealedAt,
              updatedAt: new Date(),
            },
          })
          .returning();

        // 배지 평가 + 멱등 부여 (FR-T5)
        const newBadges = await awardNewBadges(db, user.id, user.displayName);

        await db.insert(auditLog).values({
          eventId: null,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'training.progress.advanced',
          before: existing
            ? {
                pathSlug,
                challengeId: body.challengeId,
                status: existing.status,
                attempts: existing.attempts,
                xpAwarded: existing.xpAwarded,
              }
            : null,
          after: {
            pathSlug,
            challengeId: body.challengeId,
            outcome: body.outcome,
            status: nextStatus,
            attempts,
            xpAwarded,
            newBadges: newBadges.length,
          },
        });

        const allRows = await db
          .select()
          .from(trainingProgress)
          .where(eq(trainingProgress.userId, user.id));
        const xpTotal = allRows.reduce((sum, r) => sum + r.xpAwarded, 0);
        const earned = await db
          .select()
          .from(userBadges)
          .where(eq(userBadges.userId, user.id));
        return {
          row: mapProgressRow(row),
          xpTotal,
          level: deriveLevel(xpTotal, { levelThresholds: [...DEFAULT_LEVEL_THRESHOLDS] }),
          newBadges,
          badges: earned.map(mapUserBadgeRow),
        };
      },
    );

    /**
     * GET /api/training/badges — 배지 카탈로그 (공개) + 인증 시 자기 획득
     * 목록 (FR-T5).
     */
    app.get('/training/badges', async (req) => {
      const rows = await db.select().from(badgesTable);
      const earned = req.user
        ? await db
            .select()
            .from(userBadges)
            .where(eq(userBadges.userId, req.user.id))
        : [];
      return {
        badges: rows.map(mapBadgeRow),
        earned: earned.map(mapUserBadgeRow),
      };
    });

    /**
     * GET /api/training/export?format=csv|json — 진행 내보내기 (FR-T4).
     * organizer/admin — 범위 내 전체 사용자의 진행률 + 배지 + 레벨.
     */
    app.get<{ Querystring: { format?: string } }>(
      '/training/export',
      { preHandler: requireRole(app, ['organizer', 'admin']) },
      async (req, reply) => {
        const parsed = exportQuerySchema.safeParse(req.query);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const format = parsed.data.format;

        // 전체 사용자 진행률 행 + 사용자/문제 조인
        const rows = await db
          .select({
            progress: trainingProgress,
            userName: users.displayName,
            userEmail: users.email,
            challengeSlug: challenges.slug,
            challengeTitle: challenges.title,
          })
          .from(trainingProgress)
          .innerJoin(users, eq(trainingProgress.userId, users.id))
          .innerJoin(challenges, eq(trainingProgress.challengeId, challenges.id));

        const exportRows: TrainingExportRow[] = rows.map((r) => ({
          user: r.userName,
          path: r.progress.pathSlug,
          challenge: r.challengeSlug,
          status: r.progress.status as TrainingProgressStatus,
          attempts: r.progress.attempts,
          xp: r.progress.xpAwarded,
          revealedAt: r.progress.revealedAt
            ? r.progress.revealedAt.toISOString()
            : null,
        }));

        // 사용자별 레벨 (XP 합 → 파생) — 행의 level 필드에 매핑
        const xpByUser = new Map<string, number>();
        for (const r of rows) {
          xpByUser.set(
            r.progress.userId,
            (xpByUser.get(r.progress.userId) ?? 0) + r.progress.xpAwarded,
          );
        }
        const levelByUser = new Map(
          [...xpByUser.entries()].map(([userId, xp]) => [
            userId,
            deriveLevel(xp, { levelThresholds: [...DEFAULT_LEVEL_THRESHOLDS] }),
          ]),
        );
        const levels = [...levelByUser.entries()].map(([userId, level]) => ({
          userId,
          level,
        }));

        // 배지 부여 목록
        const badgeRows = await db
          .select({
            userBadges: userBadges,
            badgeSlug: badgesTable.slug,
          })
          .from(userBadges)
          .innerJoin(badgesTable, eq(userBadges.badgeId, badgesTable.id));
        const badgeExports = badgeRows.map((r) => ({
          userId: r.userBadges.userId,
          badgeSlug: r.badgeSlug,
          earnedAt: r.userBadges.earnedAt.toISOString(),
        }));

        if (format === 'csv') {
          return reply
            .type('text/csv; charset=utf-8')
            .header('content-disposition', 'attachment; filename="training-progress.csv"')
            .send(serializeTrainingProgressCsv(exportRows));
        }
        return reply
          .type('application/json; charset=utf-8')
          .send(
            serializeTrainingProgressJson({
              rows: rows.map((r, i) => ({
                ...exportRows[i]!,
                level: levelByUser.get(r.progress.userId),
              })),
              badges: badgeExports,
              levels,
            }),
          );
      },
    );
  };
}

/**
 * 등록 편의 래퍼 — 앱 팩토리(app.ts)에서 한 줄로 등록한다:
 * `registerTrainingRoutes(app, deps)`.
 */
export function registerTrainingRoutes(app: FastifyInstance, deps: TrainingDeps): void {
  app.register(trainingRoutes(deps), { prefix: '/api' });
}