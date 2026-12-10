/**
 * 제출 API — 플래그 제출 채점 플로우 + 힌트 구매 (FR-J2/J8/J9, ADR-004).
 *
 * submitFlag()는 HTTP 라우트와 WebSocket onSubmit(index.ts)이 공유하는
 * 프레임워크 독립 코어다. 플로우:
 *  a. 이벤트 상태 게이트 (live/published 아니면 409)
 *  b. (라우트 책임) Redis 레이트 리밋 `rl:{eventId}:{teamId}:submits`
 *  c. 멱등성 INSERT (teamId, challengeId, idempotencyKey) — 충돌 시 기존 결과 반환
 *  d. 플래그 검증 + 퍼스트 블러드/팀 첫 풀이 판정 → 엔진 초안 + 규칙 오버레이
 *  e. 원장 append (멱등)
 *  f. 제출 결과/점수 갱신
 *  g. 피드/리더보드 발행
 *  h. SubmitFlagResponse 반환
 */
import { and, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type {
  ChallengeConfig,
  EventConfig,
  ScoringEventType,
  ScoringRule,
  SubmissionKind,
  SubmitFlagResponse,
} from '@flagstorm/shared';
import {
  auditLog,
  challenges,
  scoringEvents,
  submissions,
  type ChallengeRow,
  type EventRow,
} from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { ScoringEventDraft } from '../ledger/types.js';
import type { AppDeps, AppOptions } from '../app.js';
import { mapSubmission } from './mappers.js';
import { badRequest, findEventBySlug, findUserTeamsInEvent } from './helpers.js';
import { requireAuth } from './auth.js';
import { scoringEventsTotal, submissionsTotal } from './metrics.js';

const submitSchema = z.object({
  idempotencyKey: z.string().min(1).max(200),
  payload: z.string().min(1).max(5000),
  kind: z
    .enum(['flag', 'attack', 'defense', 'hint_purchase', 'service_action'])
    .optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

/** pointsAwarded에 합산할 양수 델타 타입 (FLAG_SOLVED 계열 + 규칙/페이즈 보너스) */
const FLAG_POINT_TYPES: ScoringEventType[] = [
  'FLAG_SOLVED',
  'FIRST_BLOOD',
  'SECOND_BLOOD',
  'RULE_EFFECT',
  'PHASE_BONUS',
];

/** statusCodeattached Error — 프레임워크 독립 계층에서 HTTP 의미 전달용 */
function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

/** 제출/힌트 구매가 허용되는 이벤트 상태 */
function isSubmittableStatus(status: string): boolean {
  return status === 'live' || status === 'published';
}

/** 팀의 현재 총점 (원장 폴드) */
async function teamTotal(db: Db, eventId: string, teamId: string): Promise<number> {
  const [{ total }] = await db
    .select({
      total: sql<number>`COALESCE(SUM(points_delta), 0)::int`,
    })
    .from(scoringEvents)
    .where(
      and(eq(scoringEvents.eventId, eventId), eq(scoringEvents.teamId, teamId)),
    );
  return total;
}

export interface SubmitFlagInput {
  event: EventRow;
  challenge: ChallengeRow;
  team: { id: string; slug: string };
  idempotencyKey: string;
  payload: string;
  kind?: SubmissionKind;
  meta?: Record<string, unknown>;
}

/**
 * 플래그 제출 채점 코어 — 단계 c~h. 멱등 (같은 입력 재호출 시 동일 결과).
 * 레이트 리밋(단계 b)은 호출자(라우트) 책임이다.
 */
export async function submitFlag(
  deps: AppDeps,
  options: AppOptions,
  input: SubmitFlagInput,
): Promise<SubmitFlagResponse> {
  const { db, ledger, jeopardyEngine, rulesEvaluator, publisher, leaderboard } = deps;
  const { event, challenge, team } = input;

  // a. 이벤트 상태 게이트
  if (!isSubmittableStatus(event.status)) {
    throw httpError(
      409,
      `Submissions are accepted only when the event is live or published (current: ${event.status})`,
    );
  }
  // NFR-7 관측성: 게이트를 통과한 제출만 카운트한다 (거부는 미집계)
  submissionsTotal.inc({ event: event.slug });
  const eventConfig = event.config as EventConfig;

  // c. 멱등성 INSERT — 충돌 시 기존 결과 반환 (재채점 없음)
  const inserted = await db
    .insert(submissions)
    .values({
      eventId: event.id,
      teamId: team.id,
      challengeId: challenge.id,
      kind: input.kind ?? 'flag',
      payload: input.payload,
      idempotencyKey: input.idempotencyKey,
      meta: input.meta ?? {},
    })
    .onConflictDoNothing()
    .returning();

  if (inserted.length === 0) {
    const [existing] = await db
      .select()
      .from(submissions)
      .where(
        and(
          eq(submissions.teamId, team.id),
          eq(submissions.challengeId, challenge.id),
          eq(submissions.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (!existing) {
      throw httpError(
        409,
        'Submission with this idempotency key is in flight — retry',
      );
    }
    return {
      submission: mapSubmission(existing),
      scoringEvents: [],
      teamScoreAfter: await teamTotal(db, event.id, team.id),
    };
  }
  const submission = inserted[0];

  // d. 플래그 검증 (정규화는 이벤트 설정 기준)
  const normalization = eventConfig.jeopardy?.flagNormalization ?? {
    trim: true,
    caseInsensitive: false,
  };
  const validation = jeopardyEngine.validateFlag({
    flag: (challenge.config as ChallengeConfig).flag,
    submitted: input.payload,
    normalization,
    teamSlug: team.slug,
    challengeSlug: challenge.slug,
    eventSecret: options.eventFlagSecret,
  });

  // d. 퍼스트 블러드 / 팀 첫 풀이 판정 (직전 정답 제출 기준)
  const [priorCorrect, priorTeamCorrect] = await Promise.all([
    db
      .select({ id: submissions.id })
      .from(submissions)
      .where(
        and(
          eq(submissions.challengeId, challenge.id),
          eq(submissions.kind, 'flag'),
          eq(submissions.result, 'correct'),
        ),
      ),
    db
      .select({ id: submissions.id })
      .from(submissions)
      .where(
        and(
          eq(submissions.challengeId, challenge.id),
          eq(submissions.teamId, team.id),
          eq(submissions.kind, 'flag'),
          eq(submissions.result, 'correct'),
        ),
      ),
  ]);
  const firstBlood = validation.correct && priorCorrect.length === 0;
  const isFirstSolveForTeam = validation.correct && priorTeamCorrect.length === 0;

  // d. 엔진 초안 + 규칙 오버레이
  // JeopardySolveInput에 검증 결과가 없으므로 정답 제출일 때만 엔진 초안을
  // 계산한다 (오답에 FLAG_SOLVED 계열 이벤트가 기록되지 않도록).
  // 규칙 오버레이는 정답/오답 모두 트리거된다 (참가 보너스 등).
  const drafts = validation.correct
    ? await jeopardyEngine.computeSolveEvents({
        event: {
          id: event.id,
          slug: event.slug,
          config: eventConfig,
          scoringRules: event.scoringRules as ScoringRule[],
          startsAt: event.startsAt,
        },
        team: { id: team.id, slug: team.slug },
        challenge: {
          id: challenge.id,
          slug: challenge.slug,
          points: challenge.points,
          category: challenge.category,
          config: challenge.config as ChallengeConfig,
          createdAt: challenge.createdAt,
        },
        submissionId: submission.id,
        isFirstSolveForTeam,
        isFirstBloodOverall: firstBlood,
        now: new Date(),
        eventSecret: options.eventFlagSecret,
      })
    : [];
  // 규칙 multiply(team_total) 효과의 기준값 — 제출 이전 팀 총점
  const teamTotalBefore = await teamTotal(db, event.id, team.id);
  const rulesResult = await rulesEvaluator(event.scoringRules as ScoringRule[], {
    trigger: 'flag_submitted',
    subject: {
      category: challenge.category,
      points: challenge.points,
      teamSlug: team.slug,
      challengeSlug: challenge.slug,
      // 규칙 초안(draft) 계약 필드 — evaluateRules가 subject에서 읽는다.
      // 누락 시 eventId='' / teamId=null / 멱등키 `rule:{id}::`로 퇴화한다.
      eventId: event.id,
      teamId: team.id,
      uniqueRef: submission.id,
      teamTotal: teamTotalBefore,
    },
    context: {
      eventId: event.id,
      teamId: team.id,
      startsAt: event.startsAt ? event.startsAt.toISOString() : null,
    },
  });

  // e. 원장 append (멱등)
  const allDrafts: ScoringEventDraft[] = [...drafts, ...rulesResult.events];
  const persisted = await ledger.append(allDrafts);
  // NFR-7 관측성: 원장에 append된 채점 이벤트 타입별 카운터
  for (const se of persisted) {
    scoringEventsTotal.inc({ type: se.type });
  }

  // f. 제출 결과 갱신
  const pointsAwarded = allDrafts
    .filter((d) => FLAG_POINT_TYPES.includes(d.type) && d.pointsDelta > 0)
    .reduce((sum, d) => sum + d.pointsDelta, 0);
  const result = validation.correct ? 'correct' : 'incorrect';
  let updated;
  try {
    [updated] = await db
      .update(submissions)
      .set({ result, pointsAwarded })
      .where(eq(submissions.id, submission.id))
      .returning();
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      // 부분 유니크 인덱스: (team, challenge)당 정답 1회 — 동시 정답 제출 경합
      throw httpError(
        409,
        'This team already has a correct submission for this challenge',
      );
    }
    throw err;
  }

  // g. 발행 — 피드(정답 시) + 규칙 알림 + 리더보드 반영(제출당 1회 배칭, NFR-1)
  if (validation.correct) {
    await publisher.publishFeedItem(event.slug, {
      at: new Date().toISOString(),
      kind: 'flag_solved',
      text: `${team.slug} solved ${challenge.slug} (+${pointsAwarded})`,
      teamSlug: team.slug,
      challengeSlug: challenge.slug,
      points: pointsAwarded,
    });
  }
  for (const notification of rulesResult.notifications) {
    if (notification.channel === 'feed') {
      await publisher.publishFeedItem(event.slug, {
        at: new Date().toISOString(),
        kind: 'system',
        text: notification.message,
      });
    } else {
      // 'announcement' — WS 브로드캐스트 전용(영속화 없음). createdBy: 'system'
      await publisher.publishAnnouncement(event.slug, {
        id: submission.id,
        eventId: event.id,
        title: 'Rule notification',
        body: notification.message,
        priority: 'info',
        publishedAt: new Date().toISOString(),
        createdBy: 'system',
      });
    }
  }
  // 리더보드: 채점 이벤트 모두 반영 후 스냅샷 1회 조회 + 브로드캐스트 1회
  // (이전: 이벤트당 재조회/재발행 — 정답 1건에 최대 3회)
  for (const se of persisted) {
    await leaderboard.applyScoringEvent(event.id, {
      teamId: se.teamId,
      type: se.type,
      pointsDelta: se.pointsDelta,
      id: se.id,
    });
  }
  const lb = await leaderboard.getLeaderboard(event.slug);
  await publisher.publishLeaderboard(event.slug, lb.entries);

  // h. 응답
  return {
    submission: mapSubmission(updated),
    scoringEvents: persisted,
    teamScoreAfter: await teamTotal(db, event.id, team.id),
    ...(validation.correct ? { firstBlood } : {}),
  };
}

/** 플래그 제출 + 힌트 구매 라우트 */
export function submissionRoutes(
  deps: AppDeps,
  options: AppOptions,
): FastifyPluginAsync {
  const { db, redis } = deps;

  return async function submissionPlugin(app: FastifyInstance) {
    /**
     * 문제 해석 — 슬러그 또는 uuid 모두 허용 (Stream D 경로 계약).
     * 먼저 슬러그로 찾고, 없으면 uuid로 찾는다 (둘 다 실패하면 404).
     * uuid 비교는 id를 text로 캐스팅해 비-uuid 파라미터의 22P02를 피한다.
     */
    async function findChallenge(req: {
      params: { slug: string; challengeSlug: string };
    }): Promise<{ event: EventRow; challenge: ChallengeRow }> {
      const event = await findEventBySlug(db, req.params.slug, app);
      const param = req.params.challengeSlug;
      const challenge = await db.query.challenges.findFirst({
        where: and(
          eq(challenges.eventId, event.id),
          or(
            eq(challenges.slug, param),
            sql`${challenges.id}::text = ${param}`,
          ),
        ),
      });
      if (!challenge) {
        throw app.httpErrors.notFound(`Challenge not found: ${param}`);
      }
      return { event, challenge };
    }

    // POST /api/events/:slug/challenges/:challengeSlug/submit
    app.post<{ Params: { slug: string; challengeSlug: string } }>(
      '/events/:slug/challenges/:challengeSlug/submit',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const { event, challenge } = await findChallenge(req);

        // a. 본문 검증
        const parsed = submitSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        // a. 팀 멤버십 (403)
        const userTeams = await findUserTeamsInEvent(db, user.id, event.id);
        if (userTeams.length === 0) {
          throw app.httpErrors.forbidden(
            'You must join a team in this event before submitting',
          );
        }
        const team = userTeams[0].team;

        // b. 레이트 리밋 (Redis INCR + EXPIRE 60s, 초과 시 429 + Retry-After)
        const eventConfig = event.config as EventConfig;
        const rlKey = `rl:${event.id}:${team.id}:submits`;
        const count = await redis.incr(rlKey);
        if (count === 1) await redis.expire(rlKey, 60);
        const limit = eventConfig.rateLimits?.submissionsPerMinPerTeam ?? 60;
        if (count > limit) {
          const ttl = await redis.ttl(rlKey);
          await db.insert(auditLog).values({
            eventId: event.id,
            actor: { type: 'user', id: user.id, name: user.displayName },
            action: 'submission.rate_limited',
            after: { teamId: team.id, count, limit },
          });
          reply.header('Retry-After', String(ttl > 0 ? ttl : 60));
          throw app.httpErrors.tooManyRequests('Submission rate limit exceeded');
        }

        // c~h. 채점 코어
        return submitFlag(deps, options, {
          event,
          challenge,
          team: { id: team.id, slug: team.slug },
          idempotencyKey: body.idempotencyKey,
          payload: body.payload,
          kind: body.kind,
          meta: body.meta,
        });
      },
    );

    // POST /api/events/:slug/challenges/:challengeSlug/hints/:hintId/buy
    app.post<{ Params: { slug: string; challengeSlug: string; hintId: string } }>(
      '/events/:slug/challenges/:challengeSlug/hints/:hintId/buy',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const { event, challenge } = await findChallenge(req);

        if (!isSubmittableStatus(event.status)) {
          throw app.httpErrors.conflict(
            `Hints can be purchased only when the event is live or published (current: ${event.status})`,
          );
        }
        const userTeams = await findUserTeamsInEvent(db, user.id, event.id);
        if (userTeams.length === 0) {
          throw app.httpErrors.forbidden(
            'You must join a team in this event before buying hints',
          );
        }
        const team = userTeams[0].team;

        const hintId = req.params.hintId;
        const challengeConfig = challenge.config as ChallengeConfig;
        const hint = challengeConfig.hints?.find((h) => h.id === hintId);
        if (!hint) throw app.httpErrors.notFound(`Hint not found: ${hintId}`);

        // revealAt 게이트 — time 타입 힌트는 공개 시각 이전 구매 불가 (409).
        // manual 타입은 항상 허용 (구매 자체가 공개 메커니즘 — 문서화된 정책).
        if (hint.revealAt?.type === 'time') {
          const revealAt = new Date(hint.revealAt.at);
          if (new Date() < revealAt) {
            throw app.httpErrors.conflict(
              `Hint "${hint.id}" is not revealed yet (available at ${hint.revealAt.at})`,
            );
          }
        }

        // 결정적 멱등성 키 — 힌트당 1회 구매
        const idempotencyKey = `hint:${team.id}:${challenge.id}:${hint.id}`;
        const inserted = await db
          .insert(submissions)
          .values({
            eventId: event.id,
            teamId: team.id,
            challengeId: challenge.id,
            kind: 'hint_purchase',
            payload: hint.id,
            idempotencyKey,
            meta: { hintId: hint.id, cost: hint.cost },
          })
          .onConflictDoNothing()
          .returning();
        if (inserted.length === 0) {
          throw app.httpErrors.conflict('Hint already purchased by this team');
        }
        const submission = inserted[0];

        const drafts: ScoringEventDraft[] = [
          {
            eventId: event.id,
            teamId: team.id,
            type: 'HINT_COST',
            source: 'native',
            pointsDelta: -Math.abs(hint.cost),
            idempotencyKey,
            subject: {
              challengeSlug: challenge.slug,
              hintId: hint.id,
              cost: hint.cost,
            },
          },
        ];
        const persisted = await deps.ledger.append(drafts);
        const pointsAwarded = drafts.reduce((sum, d) => sum + d.pointsDelta, 0);
        const [updated] = await db
          .update(submissions)
          .set({ result: 'correct', pointsAwarded })
          .where(eq(submissions.id, submission.id))
          .returning();

        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'challenge.hint_purchased',
          before: { challengeId: challenge.id },
          after: {
            challengeId: challenge.id,
            hintId: hint.id,
            cost: hint.cost,
            submissionId: submission.id,
          },
        });

        // 리더보드 배칭 — 이벤트 모두 반영 후 조회/발행 1회 (제출과 동일 패턴)
        for (const se of persisted) {
          await deps.leaderboard.applyScoringEvent(event.id, {
            teamId: se.teamId,
            type: se.type,
            pointsDelta: se.pointsDelta,
            id: se.id,
          });
        }
        const lb = await deps.leaderboard.getLeaderboard(event.slug);
        await deps.publisher.publishLeaderboard(event.slug, lb.entries);

        return reply.code(201).send({
          submission: mapSubmission(updated),
          scoringEvents: persisted,
          teamScoreAfter: await teamTotal(db, event.id, team.id),
          // 구매로 공개되는 힌트 본문 (참가자 목록 뷰에서는 숨겨짐)
          hint: { id: hint.id, text: hint.text, cost: hint.cost },
        });
      },
    );
  };
}