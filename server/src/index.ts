/**
 * FlagStorm 서버 부트스트랩 — 설정 로드, 인프라 연결, 앱 조립, 우아한 종료.
 *
 * Stream B/C 모듈 어댑터:
 * - ledger: LedgerStore.append는 DB 행(ScoringEventRow[])을 반환하므로
 *   공유 엔티티(ScoringEvent)로 맵핑하는 얇은 어댑터를 통과시킨다.
 * - jeopardy: engines/jeopardy.ts의 순수 함수(validateFlag/computeSolveEvents)를
 *   JeopardyEngineLike 객체 인터페이스로 감싼다.
 * - rules: evaluateRules(rules, trigger)는 RulesEvaluator 계약에 그대로 대입된다.
 */
import { Redis } from 'ioredis';
import { and, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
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
import { challenges, events, teams } from './db/schema.js';
import { mapScoringEvent } from './api/mappers.js';
import { submitFlag } from './api/submissions.js';
import { LedgerStore } from './ledger/store.js';
import {
  computeSolveEvents,
  normalizeFlag,
  validateFlag,
} from './engines/jeopardy.js';
import { evaluateRules } from './engines/rules.js';
import { createLeaderboardService } from './realtime/leaderboard.js';
import { createRedisPublisher } from './realtime/redis-publisher.js';
import {
  registerWs,
  type WsAuthContext,
  type WsSubmitResult,
} from './realtime/ws.js';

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
    cookieSecure: config.NODE_ENV === 'production',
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

  // Stream C의 createLeaderboardService는 스키마 제네릭 없는 NodePgDatabase를
  // 받는다 — 스키마가 붙은 우리 db는 캐스트로 통과시킨다.
  // (Stream C 권장: 파라미터를 NodePgDatabase<any>로 확장하면 캐스트 불필요)
  const leaderboard = createLeaderboardService(redis, db as unknown as NodePgDatabase);
  const deps: AppDeps = {
    db,
    redis,
    ledger,
    jeopardyEngine,
    rulesEvaluator: evaluateRules,
    publisher: createRedisPublisher(redis),
    leaderboard,
  };

  const app = buildApp(deps, options);

  // WebSocket 제출 — HTTP 라우트와 동일한 채점 코어(submitFlag)를 공유한다.
  // 팀 신원은 WS 토큰 클레임(auth.teamId)에서 오며, 없으면 meta.teamId로 대체한다.
  await registerWs(app, {
    redis,
    leaderboard,
    authSecret: options.sessionSecret,
    onSubmit: async (
      eventSlug: string,
      challengeSlug: string,
      submission: SubmitFlagRequest,
      auth: WsAuthContext,
    ): Promise<WsSubmitResult> => {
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
            eq(challenges.slug, challengeSlug),
          ),
        });
        if (!challenge) {
          return {
            ok: false,
            error: { code: 'not_found', message: `Challenge not found: ${challengeSlug}` },
          };
        }
        const teamId =
          auth.teamId ??
          (typeof submission.meta?.teamId === 'string' ? submission.meta.teamId : null);
        if (!teamId) {
          return {
            ok: false,
            error: {
              code: 'bad_request',
              message: 'WS submission requires an authenticated teamId (token claim or meta.teamId)',
            },
          };
        }
        const team = await db.query.teams.findFirst({
          where: and(eq(teams.id, teamId), eq(teams.eventId, event.id)),
        });
        if (!team) {
          return {
            ok: false,
            error: { code: 'forbidden', message: `Team not found in event "${eventSlug}"` },
          };
        }
        const result = await submitFlag(deps, options, {
          event,
          challenge,
          team: { id: team.id, slug: team.slug },
          idempotencyKey: submission.idempotencyKey,
          payload: submission.payload,
          kind: submission.kind,
          meta: submission.meta,
        });
        return { ok: true, submission: result };
      } catch (err) {
        return {
          ok: false,
          error: {
            code: 'submission_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    },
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