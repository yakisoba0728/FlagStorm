/**
 * 제출 API — 플래그 제출 채점 플로우 + 힌트 구매 (FR-J2/J8/J9, ADR-004).
 *
 * submitFlag()는 HTTP 라우트와 WebSocket onSubmit(index.ts)이 공유하는
 * 프레임워크 독립 코어다. 플로우:
 *  a. 이벤트 상태 게이트 (live/published 아니면 409)
 *  b. (라우트 책임) Redis 레이트 리밋 `rl:{eventId}:{teamId}:submits`
 *  c. 멱등성 INSERT (teamId, challengeId, idempotencyKey) — 충돌 시 기존 결과 반환
 *  d. 플래그 검증 + 퍼스트 블러드/팀 첫 풀이 판정 → 엔진 초안 + 규칙 오버레이
 *  e. 제출 결과/점수 갱신 (원장 append 전 — 동시 정답 경합에서 이중 채점 방지)
 *  f. 원장 append (멱등)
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
  type SubmissionRow,
} from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { ScoringEventDraft } from '../ledger/types.js';
import type { AppDeps, AppOptions } from '../app.js';
import { mapSubmission } from './mappers.js';
import {
  badRequest,
  findEventBySlug,
  findUserTeamsInEvent,
  isEventWriter,
  isSubmittableStatus,
  persistAndPublishScoringEvents,
  rateLimitHit,
} from './helpers.js';
import {
  findPreviousPublishedChallenge,
  isChallengeUnlocked,
  teamSolveStats,
} from './challenges.js';
import { requireAuth } from './auth.js';
import { scoringEventsTotal, submissionsTotal } from './metrics.js';

/**
 * 제출 본문 스키마 — REST(POST /submissions)와 WS submit이 공유한다
 * (realtime/ws.ts가 import — 동일 검증으로 채널 간 갭 제거).
 */
export const submitSchema = z.object({
  idempotencyKey: z.string().min(1).max(200),
  payload: z.string().min(1).max(5000),
  kind: z
    .enum(['flag', 'attack', 'defense', 'hint_purchase', 'service_action'])
    .optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

/** pointsAwarded에 합산할 양수 델타 타입 (FLAG_SOLVED 계열 + 규칙/페이즈 보너스 + 힌트 환불) */
const FLAG_POINT_TYPES: ScoringEventType[] = [
  'FLAG_SOLVED',
  'FIRST_BLOOD',
  'SECOND_BLOOD',
  'RULE_EFFECT',
  'PHASE_BONUS',
  'HINT_REFUND',
];

/** statusCodeattached Error — 프레임워크 독립 계층에서 HTTP 의미 전달용 */
function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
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
  /**
   * FR-J6 공개 게이트 면제 여부 (보안 리뷰 지적 #1). submitFlag가 REST/WS
   * 채널 간 패리티를 구조적으로 보장하기 위해 게이트를 코어가 강제한다 —
   * 라이터(organizer/admin/이벤트 생성자)는 게이트를 면제하고, 비라이터는
   * isChallengeUnlocked 판정을 통과해야 제출이 허용된다. 미지정(false)이면
   * 게이트가 적용된다 (fail-closed).
   */
  isWriter?: boolean;
}

/**
 * FR-J6 공개 게이트 — 비라이터는 미해제 문제의 제출/구매가 차단된다.
 * submitFlag(REST/WS 공유 코어)와 힌트 구매 라우트가 공유해 채널 간 패리티를
 * 보장한다 (보안 리뷰 지적 #1·#2). isWriter(organizer/admin/이벤트 생성자)는
 * 게이트를 면제한다. 게이트 판정/의미는 challenges.ts isChallengeUnlocked —
 * 목록 비공개 필터링과 제출/구매 차단이 일관된다.
 */
async function assertChallengeUnlocked(
  db: Db,
  event: EventRow,
  challenge: ChallengeRow,
  team: { id: string },
  isWriter: boolean,
): Promise<void> {
  if (isWriter) return;
  // 보안 리뷰(2차) 지적: 문제 상태 차원 누락 — 비라이터는 게시된 문제만
  // 제출/구매 대상이다. 미게시(draft 등) 문제는 존재 자체를 노출하지 않고
  // 404를 반환한다 (visibility/enumeration 갭 방지).
  if (challenge.status !== 'published') {
    throw httpError(404, 'Challenge not found');
  }
  const { solvedIds, countByCategory } = await teamSolveStats(db, team.id);
  const previousId = await findPreviousPublishedChallenge(db, event.id, challenge);
  const unlocked = isChallengeUnlocked(
    (challenge.config as ChallengeConfig).unlock,
    {
      now: new Date(),
      solvedChallengeIds: solvedIds,
      solvedCountByCategory: countByCategory,
      previousChallengeId: previousId,
    },
  );
  if (!unlocked) {
    // 비라이터 rejection 메시지에는 문제 슬러그를 노출하지 않는다
    // (enumeration 갭 방지 — 상태 코드와 일반 메시지로만 전달).
    throw httpError(409, 'Challenge is not yet unlocked');
  }
}

/**
 * 플래그 제출 채점 코어 — 단계 a~c(게이트+멱등 INSERT)와 채점 코어
 * (scoreSubmission, 단계 d~h)로 분리된 진입점. 멱등 (같은 입력 재호출 시
 * 동일 결과; pending 행은 채점 재개 — M-4). 레이트 리밋(단계 b)은 호출자
 * (라우트) 책임이다.
 */
export async function submitFlag(
  deps: AppDeps,
  options: AppOptions,
  input: SubmitFlagInput,
): Promise<SubmitFlagResponse> {
  const { db } = deps;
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

  // FR-J6 공개 게이트 — 비라이터는 미해제 문제의 제출이 차단된다. 게이트를
  // 공유 코어(submitFlag)에 두어 REST 라우트와 WS onSubmit 양 채널이 동일
  // 판정으로 차단된다 (보안 리뷰 지적 #1 — 채널 간 게이트 패리티).
  await assertChallengeUnlocked(db, event, challenge, team, input.isWriter ?? false);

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
    if (existing.result !== 'pending') {
      // 이미 채점 완료된 재전송 — 기존 결과 반환 (재채점 없음)
      return {
        submission: mapSubmission(existing),
        scoringEvents: [],
        teamScoreAfter: await teamTotal(db, event.id, team.id),
      };
    }
    // M-4(보안) / 동시성 M2 — 첫 요청이 INSERT 후 채점 완료 전에 종료된
    // 경우(크래시/프로세스 종료), 같은 멱등성 키 재시도가 채점을 재개한다.
    // 원장 append는 결정적 키 멱등이라 부분 실행 후 재개도 안전하다 (ADR-004):
    // 크래시 시점에 따라 (초안 계산 전 | 원장 append 후) 어느 지점이든
    // 재개 시 같은 키로 dedup되어 점수 유실/이중 지급이 없다.
    return scoreSubmission(deps, options, input, existing);
  }
  return scoreSubmission(deps, options, input, inserted[0]);
}

/**
 * submitFlag 단계 d~h 채점 코어 — 신규 INSERT 경로와 멱등 재개 경로(M-4)가
 * 공유한다. 이미 영속된 제출 행을 받아 검증 → 결과 갱신 → 원장 append →
 * 발행 → 응답을 수행한다. 레이트 리밋(단계 b)은 호출자(라우트) 책임이다.
 */
async function scoreSubmission(
  deps: AppDeps,
  options: AppOptions,
  input: SubmitFlagInput,
  submission: SubmissionRow,
): Promise<SubmitFlagResponse> {
  const { db, jeopardyEngine, rulesEvaluator, publisher } = deps;
  const { event, challenge, team } = input;
  const eventConfig = event.config as EventConfig;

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

  // d. 퍼스트 블러드 / 팀 첫 풀이 판정 (직전 정답 제출 기준). 존재 검사만
  // 사용하므로 LIMIT 1 — 매 제출 전체 정답 행 스캔을 제거한다 (스케일 부하에서
  // 문제당 제출이 늘수록 스캔 비용 증가 → 존재 검사로 O(1) 수렴).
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
      )
      .limit(1),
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
      )
      .limit(1),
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

  // e. 제출 결과 갱신 — 원장 append 전에 수행한다 (경합 순서 수정).
  //    부분 유니크 인덱스 submissions_one_correct_uid가 (team, challenge)당
  //    정답 1회를 DB 수준에서 강제한다: 동시 정답 제출(다른 멱등성 키)이
  //    들어오면 먼저 커밋된 쪽만 result='correct'로 갱신되고, 나중 쪽은
  //    23505 → 409로 거부된다. 갱신이 선행되면 패배한 요청은 원장에
  //    채점 이벤트를 남기기 전에 끝나서 (team, challenge)당 채점 이벤트
  //    세트가 정확히 하나만 원장에 기록된다 (이전 순서: append → update는
  //    양쪽 모두 append 후 패배한 쪽이 409를 받아도 원장에 중복 세트가
  //    남아 같은 팀에게 이중 점수를 줄 수 있었다).
  // J10 힌트 환불 (FR-J10) — hintRefundPolicy='full'일 때 정답 솔브 시 해당
  // (팀, 문제)의 HINT_COST 합을 환불한다. 멱등 키는 팀·문제당 1회
  // (`hint_refund:{teamId}:{challengeId}`) — 환불 이후의 추가 힌트 구매는
  // 재환불되지 않는다 (문서화된 한계; 세션 단위 환불이 필요하면 키 확장).
  const refundDrafts: ScoringEventDraft[] = [];
  if (validation.correct && eventConfig.jeopardy?.hintRefundPolicy === 'full') {
    const [{ refundTotal }] = await db
      .select({
        refundTotal: sql<number>`COALESCE(SUM(-${scoringEvents.pointsDelta}), 0)::int`,
      })
      .from(scoringEvents)
      .where(
        and(
          eq(scoringEvents.eventId, event.id),
          eq(scoringEvents.teamId, team.id),
          eq(scoringEvents.type, 'HINT_COST'),
          sql`${scoringEvents.subject} ->> 'challengeSlug' = ${challenge.slug}`,
        ),
      );
    if (refundTotal > 0) {
      refundDrafts.push({
        eventId: event.id,
        teamId: team.id,
        type: 'HINT_REFUND',
        source: 'native',
        pointsDelta: refundTotal,
        idempotencyKey: `hint_refund:${team.id}:${challenge.id}`,
        subject: {
          challengeSlug: challenge.slug,
          reason: 'hintRefundPolicy=full',
        },
      });
    }
  }

  const allDrafts: ScoringEventDraft[] = [
    ...drafts,
    ...refundDrafts,
    ...rulesResult.events,
  ];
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

  // f. 원장 append (멱등) + 리더보드 반영/발행 — 갱신 성공 후 수행된다.
  //    H1: append → applyScoringEvent → 스냅샷 발행 시퀀스를 공통 헬퍼로
  //    배칭한다 (제출당 리더보드 발행 1회, NFR-1).
  const persisted = await persistAndPublishScoringEvents(
    deps,
    event.id,
    event.slug,
    allDrafts,
  );
  // NFR-7 관측성: 원장에 append된 채점 이벤트 타입별 카운터
  for (const se of persisted) {
    scoringEventsTotal.inc({ type: se.type });
  }

  // g. 발행 — 피드(정답 시) + 규칙 알림 (리더보드 반영/발행은 위 헬퍼에서
  //    채점 이벤트와 배칭 처리됨 — 제출당 리더보드 발행 1회, NFR-1)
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

        // b. 레이트 리밋 (H2 공통 헬퍼 rateLimitHit — Redis INCR + EXPIRE 60s,
        //    초과 시 429 + Retry-After + 감사 기록)
        const eventConfig = event.config as EventConfig;
        const rlKey = `rl:${event.id}:${team.id}:submits`;
        const limit = eventConfig.rateLimits?.submissionsPerMinPerTeam ?? 60;
        const rl = await rateLimitHit(redis, rlKey, limit);
        if (!rl.allowed) {
          await db.insert(auditLog).values({
            eventId: event.id,
            actor: { type: 'user', id: user.id, name: user.displayName },
            action: 'submission.rate_limited',
            after: { teamId: team.id, count: rl.count, limit },
          });
          reply.header('Retry-After', String(rl.retryAfterSec));
          throw app.httpErrors.tooManyRequests('Submission rate limit exceeded');
        }

        // c~h. 채점 코어 — FR-J6 공개 게이트는 submitFlag 코어가 REST/WS 양
        // 채널에 강제한다 (보안 리뷰 지적 #1). 라이터(organizer/admin/생성자)는
        // isWriter로 면제, 비라이터는 미해제 문제 제출이 409로 차단된다.
        return submitFlag(deps, options, {
          event,
          challenge,
          team: { id: team.id, slug: team.slug },
          idempotencyKey: body.idempotencyKey,
          payload: body.payload,
          kind: body.kind,
          meta: body.meta,
          isWriter: isEventWriter(user, event),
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

        // FR-J6 공개 게이트 — 비라이터는 미해제 문제의 힌트를 살 수 없다
        // (보안 리뷰 지적 #2 — 제출 경로(submitFlag)와 동일한 게이트를 힌트
        // 구매에 적용해 채널/액션 간 패리티를 보장한다).
        await assertChallengeUnlocked(
          db,
          event,
          challenge,
          team,
          isEventWriter(user, event),
        );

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
        // H1 공통 헬퍼 — 원장 append → 리더보드 반영 → 발행 배칭 (제출과 동일 패턴)
        const persisted = await persistAndPublishScoringEvents(
          deps,
          event.id,
          event.slug,
          drafts,
        );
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