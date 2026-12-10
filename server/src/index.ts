/**
 * FlagStorm 서버 부트스트랩 — 설정 로드, 인프라 연결, 앱 조립, 우아한 종료.
 *
 * Stream B/C 모듈 어댑터:
 * - ledger: LedgerStore.append는 DB 행(ScoringEventRow[])을 반환하므로
 *   공유 엔티티(ScoringEvent)로 맵핑하는 얇은 어댑터를 통과시킨다.
 * - jeopardy: engines/jeopardy.ts의 순수 함수(validateFlag/computeSolveEvents)를
 *   JeopardyEngineLike 객체 인터페이스로 감싼다.
 * - rules: evaluateRules(rules, trigger)는 RulesEvaluator 계약에 그대로 대입된다.
 *
 * 리더보드 내구성 (ADR-004): 부트스트랩 시 live/scoring 이벤트에 대해
 * restoreFromLedger 1회 + startSnapshotScheduler(60s) 와이어링. 이벤트가
 * 사후에 live로 전이되면 deps.onEventWentLive 훅이 동일 로직을 수행한다.
 */
import { Redis } from 'ioredis';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { SubmitFlagRequest } from '@flagstorm/shared';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import {
  buildApp,
  type AppDeps,
  type AppOptions,
  type JeopardyEngineLike,
  type LedgerStoreLike,
} from './app.js';
import { challenges, events } from './db/schema.js';
import { mapScoringEvent } from './api/mappers.js';
import { findUserTeamsInEvent } from './api/helpers.js';
import { submitFlag } from './api/submissions.js';
import { LedgerStore } from './ledger/store.js';
import {
  computeSolveEvents,
  normalizeFlag,
  validateFlag,
} from './engines/jeopardy.js';
import { evaluateRules } from './engines/rules.js';
import {
  createLeaderboardService,
  startSnapshotScheduler,
  type SnapshotScheduler,
} from './realtime/leaderboard.js';
import { createRedisPublisher } from './realtime/redis-publisher.js';
import {
  registerWs,
  type WsAuthContext,
  type WsSubmitResult,
} from './realtime/ws.js';

export type WsSubmitHandler = (
  eventSlug: string,
  challengeSlug: string,
  submission: SubmitFlagRequest,
  auth: WsAuthContext,
) => Promise<WsSubmitResult>;

/**
 * WS submit 처리기 — HTTP 라우트와 동일한 채점 코어(submitFlag)를 공유한다.
 *
 * 팀 신원 해석 (CRITICAL fix): 세션 토큰에 teamId 클레임이 없으므로 REST 경로와
 * 동일하게 멤버십 기반으로 해석한다 — 클라이언트 제어 메타(meta.teamId)를
 * 신원으로 사용하지 않는다. auth.teamId 클레임이 멤버십 목록에 있으면 우선.
 *
 * 문제 해석은 슬러그 또는 uuid (REST와 동일 계약).
 * ack 페이로드는 WsAckMessage 계약대로 Submission 엔티티(result.submission).
 */
export function createWsSubmitHandler(
  deps: AppDeps,
  options: AppOptions,
): WsSubmitHandler {
  const { db } = deps;
  return async (eventSlug, challengeSlug, submission, auth) => {
    try {
      const event = await db.query.events.findFirst({
        where: eq(events.slug, eventSlug),
      });
      if (!event) {
        return {
          ok: false,
          error: { code: 'not_found', message: `Event not found: ${eventSlug}` },
        };
      }
      const challenge = await db.query.challenges.findFirst({
        where: and(
          eq(challenges.eventId, event.id),
          or(
            eq(challenges.slug, challengeSlug),
            sql`${challenges.id}::text = ${challengeSlug}`,
          ),
        ),
      });
      if (!challenge) {
        return {
          ok: false,
          error: {
            code: 'not_found',
            message: `Challenge not found: ${challengeSlug}`,
          },
        };
      }
      const userTeams = await findUserTeamsInEvent(db, auth.userId, event.id);
      if (userTeams.length === 0) {
        return {
          ok: false,
          error: {
            code: 'forbidden',
            message:
              'User has no team in this event — join or create a team first',
          },
        };
      }
      const team =
        userTeams.find((t) => t.team.id === auth.teamId)?.team ??
        userTeams[0].team;

      const result = await submitFlag(deps, options, {
        event,
        challenge,
        team: { id: team.id, slug: team.slug },
        idempotencyKey: submission.idempotencyKey,
        payload: submission.payload,
        kind: submission.kind,
        meta: submission.meta,
      });
      // WsAckMessage 계약: submission?: Submission
      return { ok: true, submission: result.submission };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'submission_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  };
}

export async function start(): Promise<{
  app: ReturnType<typeof buildApp>;
  config: ReturnType<typeof loadConfig>;
  db: ReturnType<typeof createDb>;
  redis: Redis;
}> {
  const config = loadConfig();
  const db = createDb(config.DATABASE_URL);
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });

  const options: AppOptions = {
    sessionSecret: config.SESSION_SECRET,
    eventFlagSecret: config.EVENT_FLAG_SECRET,
    cookieSecure: config.cookieSecure,
    corsOrigins: config.CORS_ORIGINS,
    rateLimitMax: config.RATE_LIMIT_MAX,
    rateLimitWindowSec: config.RATE_LIMIT_WINDOW_SEC,
    logLevel: config.NODE_ENV === 'test' ? 'silent' : 'info',
  };

  // Stream B 원장: 행 → 공유 엔티티 맵핑 어댑터
  const ledgerStore = new LedgerStore(db);
  const ledger: LedgerStoreLike = {
    append: async (drafts) => (await ledgerStore.append(drafts)).map(mapScoringEvent),
  };

  // Stream B Jeopardy 순수 함수 → 소비 계약 객체 어댑터
  const jeopardyEngine: JeopardyEngineLike = {
    validateFlag: ({ flag, submitted, normalization, teamSlug, challengeSlug, eventSecret }) => {
      const normalized = normalizeFlag(submitted, normalization);
      return {
        correct: validateFlag(
          flag,
          normalized,
          teamSlug,
          challengeSlug,
          eventSecret,
          normalization,
        ),
        normalized,
      };
    },
    computeSolveEvents: async (input) => computeSolveEvents(input),
  };

  const leaderboard = createLeaderboardService(redis, db);

  // ADR-004 내구성 — 원장 복원(멱등) + 이벤트별 스냅샷 스케줄러 1회 등록
  // (스냅샷 실패는 스케줄러 기본 onError로 보고 — 프로세스 alive 유지)
  const schedulers = new Map<string, SnapshotScheduler>();
  const ensureDurable = async (eventId: string): Promise<void> => {
    await leaderboard.restoreFromLedger(eventId);
    if (!schedulers.has(eventId)) {
      schedulers.set(
        eventId,
        startSnapshotScheduler(leaderboard, eventId, 60_000),
      );
    }
  };
  const activeEvents = await db
    .select({ id: events.id })
    .from(events)
    .where(inArray(events.status, ['live', 'scoring']));
  for (const ev of activeEvents) {
    await ensureDurable(ev.id);
  }

  const deps: AppDeps = {
    db,
    redis,
    ledger,
    jeopardyEngine,
    rulesEvaluator: evaluateRules,
    publisher: createRedisPublisher(redis),
    leaderboard,
    onEventWentLive: ensureDurable,
  };

  const app = buildApp(deps, options);

  // WebSocket 제출 — HTTP 라우트와 동일한 채점 코어를 공유한다
  await registerWs(app, {
    redis,
    leaderboard,
    authSecret: options.sessionSecret,
    onSubmit: createWsSubmitHandler(deps, options),
  });

  await app.listen({ port: config.PORT, host: config.HOST });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    // 10초 내 종료되지 않으면 강제 종료 (드레이닝 데드라인)
    const timer = setTimeout(() => process.exit(1), 10_000);
    timer.unref();
    try {
      await app.close();
      for (const scheduler of schedulers.values()) scheduler.stop();
      redis.disconnect();
      await db.$client.end();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'shutdown failed');
      process.exit(1);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  return { app, config, db, redis };
}

// 직접 실행 시에만 부트스트랩 (모듈 import 시 자동 실행 방지)
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  start().catch((err) => {
    console.error('failed to start FlagStorm server:', err);
    process.exit(1);
  });
}