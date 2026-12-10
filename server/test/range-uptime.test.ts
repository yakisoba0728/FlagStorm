/**
 * M5 레인지 업타임 보너스 accrual 통합 테스트 — accrueRangeUptimeBonus
 * (index.ts export).
 *
 * 검증: 직전 완료 1시간 창 정산(팀당 RANGE_UPTIME_BONUS,
 * delta = uptimeBonusPerHour), 같은 창 재실행 멱등 dedup, 다음 시간 새
 * 창, 게이트(scoring 비활성 / 이벤트 finished).
 * 실제 PG/Redis + 실제 LedgerStore + Fake 리더보드/퍼블리셔.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import { accrueRangeUptimeBonus } from '../src/index.js';
import { buildApp, type AppDeps, type LedgerStoreLike } from '../src/app.js';
import { createDb, type Db } from '../src/db/client.js';
import { LedgerStore } from '../src/ledger/store.js';
import { mapScoringEvent } from '../src/api/mappers.js';
import { instances } from '../src/db/schema.js';
import {
  FakeJeopardyEngine,
  FakeLeaderboard,
  FakePublisher,
  createFakeRulesEvaluator,
} from './fakes.js';
import { registerUser, createLiveEvent, createTeam, promoteToOrganizer } from './helpers.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './infra.js';

describe('M5 레인지 업타임 보너스 accrual (accrueRangeUptimeBonus)', () => {
  let app: FastifyInstance;
  let db: Db;
  let redis: Redis;
  let publisher: FakePublisher;
  let deps: AppDeps;

  beforeAll(async () => {
    db = createDb(TEST_DATABASE_URL);
    redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
    const ledgerStore = new LedgerStore(db);
    const ledger: LedgerStoreLike = {
      append: async (drafts) =>
        (await ledgerStore.append(drafts)).map(mapScoringEvent),
    };
    publisher = new FakePublisher();
    deps = {
      db,
      redis,
      ledger,
      jeopardyEngine: new FakeJeopardyEngine(),
      rulesEvaluator: createFakeRulesEvaluator(),
      publisher,
      leaderboard: new FakeLeaderboard(),
    };
    app = buildApp(deps, {
      sessionSecret: 'test-session-secret-range-0123456789',
      eventFlagSecret: 'test-event-flag-secret-range-123456',
      logLevel: 'silent',
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    redis.disconnect();
    await db.$client.end();
  });

  /** 실행 중 레인지 인스턴스 행 삽입 (instances, kind='range') */
  async function seedRangeInstance(eventId: string, teamId: string) {
    await db.insert(instances).values({
      eventId,
      teamId,
      provider: 'local',
      providerRef: null,
      kind: 'range',
      refId: null,
      status: 'running',
      lastAccessedAt: new Date(),
      createdAt: new Date(),
      destroyedAt: null,
    });
  }

  it('직전 완료 1시간 창 — 팀당 RANGE_UPTIME_BONUS 1건 + 재실행 멱등', async () => {
    const user = await registerUser(app);
    await promoteToOrganizer(db, user.id);
    const slug = `range-up-${randomUUID().slice(0, 8)}`;
    const event = await createLiveEvent(app, user.headers, slug, {
      cyberRange: {
        scoring: {
          enabled: true,
          uptimeBonusPerHour: 10,
          quotaPenaltyPoints: 5,
        },
      },
    });
    const teamA = await createTeam(app, user.headers, slug, 'Range A');
    const teamB = await createTeam(app, user.headers, slug, 'Range B');
    await seedRangeInstance(event.id, teamA.id);
    await seedRangeInstance(event.id, teamB.id);

    // 임의의 시간 내 시각 → windowStart = 직전 완료 에폭 1시간 경계 (09:00)
    const now = new Date('2026-01-01T10:23:45Z');
    const evs = await accrueRangeUptimeBonus(deps, event.id, now);
    expect(evs).toHaveLength(2);
    expect(evs.every((e) => e.type === 'RANGE_UPTIME_BONUS')).toBe(true);
    // delta = floor(10 × 60분 / 60) = 10 (시간당 보너스/팀)
    expect(evs.every((e) => e.pointsDelta === 10)).toBe(true);
    expect(evs.map((e) => e.teamId).sort()).toEqual(
      [teamA.id, teamB.id].sort(),
    );
    // 멱등 키 = `range-up:{teamId}:{windowStartIso}` (직전 완료 창)
    expect(evs[0].idempotencyKey).toMatch(
      /^range-up:[0-9a-f-]+:2026-01-01T09:00:00\.000Z$/,
    );

    // 같은 시간대의 나중 틱 재실행 — 동일 창 키 dedup (중복 크레딧 없음)
    const again = await accrueRangeUptimeBonus(
      deps,
      event.id,
      new Date('2026-01-01T10:55:00Z'),
    );
    expect(again.map((e) => e.id).sort()).toEqual(
      evs.map((e) => e.id).sort(),
    );

    // 다음 시간(11:05 → windowStart 10:00) — 새 창 크레딧
    const nextHour = await accrueRangeUptimeBonus(
      deps,
      event.id,
      new Date('2026-01-01T11:05:00Z'),
    );
    expect(nextHour).toHaveLength(2);
    expect(
      nextHour.every((e) =>
        e.idempotencyKey.includes('2026-01-01T10:00:00.000Z'),
      ),
    ).toBe(true);

    // 리더보드 발행은 콜백당 1회 배칭 (3회 호출 → ≥3회 발행, NFR-1)
    expect(publisher.leaderboards.length).toBeGreaterThanOrEqual(3);
  });

  it('게이트 — scoring 비활성 / 이벤트 finished면 크레딧 없음', async () => {
    const user = await registerUser(app);
    await promoteToOrganizer(db, user.id);

    // 이벤트 1 — scoring.enabled false → 실행 중 인스턴스가 있어도 크레딧 없음
    const slug1 = `range-off-${randomUUID().slice(0, 8)}`;
    const event1 = await createLiveEvent(app, user.headers, slug1, {
      cyberRange: {
        scoring: {
          enabled: false,
          uptimeBonusPerHour: 10,
          quotaPenaltyPoints: 5,
        },
      },
    });
    const team1 = await createTeam(app, user.headers, slug1, 'Gate A');
    await seedRangeInstance(event1.id, team1.id);
    expect(await accrueRangeUptimeBonus(deps, event1.id)).toHaveLength(0);

    // 이벤트 2 — enabled지만 finished 전이 후 → 크레딧 없음 (드립트 방지)
    const slug2 = `range-fin-${randomUUID().slice(0, 8)}`;
    const event2 = await createLiveEvent(app, user.headers, slug2, {
      cyberRange: {
        scoring: {
          enabled: true,
          uptimeBonusPerHour: 30,
          quotaPenaltyPoints: 5,
        },
      },
    });
    const team2 = await createTeam(app, user.headers, slug2, 'Gate B');
    await seedRangeInstance(event2.id, team2.id);
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/events/${slug2}/status`,
      headers: user.headers,
      payload: { status: 'finished' },
    });
    expect(patch.statusCode).toBe(200);
    expect(await accrueRangeUptimeBonus(deps, event2.id)).toHaveLength(0);
  });
});