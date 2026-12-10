/**
 * 통합 테스트 — 리더보드 집계 서비스 (실제 Docker Redis 6382 + Postgres 5435).
 * 시드 데이터는 테스트 파일 단위 TRUNCATE로 초기화한다.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import {
  challenges,
  events,
  scoreSnapshots,
  scoringEvents,
  teams,
  users,
} from '../../src/db/schema.js';
import {
  createLeaderboardService,
  startSnapshotScheduler,
} from '../../src/realtime/leaderboard.js';
import {
  cleanupEventRedis,
  isPgUp,
  isRedisUp,
  makeTestRedis,
  resetTestDatabase,
  setupTestDatabase,
  uniqueSlug,
  waitFor,
} from './infra.js';

const infraUp = (await isRedisUp()) && (await isPgUp());

/** 시드 헬퍼 결과 */
interface Fixture {
  eventId: string;
  eventSlug: string;
  teamA: { id: string; slug: string; name: string };
  teamB: { id: string; slug: string; name: string };
  teamC: { id: string; slug: string; name: string };
}

describe.skipIf(!infraUp)('leaderboard service (integration)', () => {
  let redis: Redis;
  let pool: Pool;
  let db: NodePgDatabase;
  /** 전 테스트 공용 시드 사용자 (events/teams/challenges createdBy FK) */
  let userId: string;

  beforeAll(async () => {
    redis = makeTestRedis();
    await redis.connect();
    pool = await setupTestDatabase();
    db = drizzle(pool);
    await resetTestDatabase(pool);
    userId = randomUUID();
    await db.insert(users).values({
      id: userId,
      email: `leaderboard-test-${Date.now()}@test.local`,
      passwordHash: 'x',
      displayName: 'Tester',
    });
  });

  afterAll(async () => {
    redis?.disconnect();
    await pool?.end().catch(() => undefined);
  });

  /** 이벤트 + 팀 3개 시드 (매 호출 새 이벤트, 공용 사용자 소유) */
  async function seedFixture(prefix = 'lb'): Promise<Fixture> {
    const createdBy = userId;
    const eventSlug = uniqueSlug(prefix);
    const eventId = randomUUID();
    await db.insert(events).values({
      id: eventId,
      slug: eventSlug,
      name: 'Test Event',
      modes: ['jeopardy'],
      config: {},
      createdBy,
    });
    const mk = async (slug: string, name: string) => {
      const id = randomUUID();
      await db.insert(teams).values({
        id,
        eventId,
        slug,
        name,
        joinCode: randomUUID().slice(0, 8).toUpperCase(),
        createdBy,
      });
      return { id, slug, name };
    };
    return {
      eventId,
      eventSlug,
      teamA: await mk(`${prefix}-a`, 'Alpha Team'),
      teamB: await mk(`${prefix}-b`, 'Bravo Team'),
      teamC: await mk(`${prefix}-c`, 'Charlie Team'),
    };
  }

  it('applyScoringEvent: 멱등 (같은 이벤트 id 2회 → 1회만 집계)', async () => {
    const fx = await seedFixture('idem');
    const svc = createLeaderboardService(redis, db);
    const ev = { id: 1, teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 100 };
    await svc.applyScoringEvent(fx.eventId, ev);
    await svc.applyScoringEvent(fx.eventId, ev); // 중복 반영 시도
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamA.id))).toBe(100);
    const bd = await redis.hgetall(`lb:${fx.eventId}:bd:${fx.teamA.id}`);
    expect(Number(bd.jeopardy)).toBe(100);
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });

  it('applyScoringEvent: 팀 없는 이벤트는 총점 제외, 타입별 버킷 매핑', async () => {
    const fx = await seedFixture('buck');
    const svc = createLeaderboardService(redis, db);
    await svc.applyScoringEvent(fx.eventId, { id: 10, teamId: null, type: 'PHASE_BONUS', pointsDelta: 50 });
    await svc.applyScoringEvent(fx.eventId, { id: 11, teamId: fx.teamB.id, type: 'AD_ATTACK_POINT', pointsDelta: 30 });
    await svc.applyScoringEvent(fx.eventId, { id: 12, teamId: fx.teamB.id, type: 'AD_DEFENSE_POINT', pointsDelta: 15 });
    await svc.applyScoringEvent(fx.eventId, { id: 13, teamId: fx.teamC.id, type: 'KOTH_HOLD', pointsDelta: 40 });
    await svc.applyScoringEvent(fx.eventId, { id: 14, teamId: fx.teamC.id, type: 'RULE_EFFECT', pointsDelta: -20 });

    expect(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamA.id)).toBeNull();
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamB.id))).toBe(45);
    const bdB = await redis.hgetall(`lb:${fx.eventId}:bd:${fx.teamB.id}`);
    expect(Number(bdB.attack)).toBe(30);
    expect(Number(bdB.defense)).toBe(15);
    const bdC = await redis.hgetall(`lb:${fx.eventId}:bd:${fx.teamC.id}`);
    expect(Number(bdC.koth)).toBe(40);
    expect(Number(bdC.penalty)).toBe(-20);
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });

  it('applyScoringEvent 원자성 (무결성 H1): 게이트+증분 Lua 단일 EVAL — total === Σ버킷, 멱등 재반영', async () => {
    const fx = await seedFixture('atomic');
    const svc = createLeaderboardService(redis, db);
    // 혼합 타입 3건 — SADD(멱등 게이트) + ZINCRBY(총점) + HINCRBYFLOAT(버킷)이
    // 단일 EVAL로 원자 커밋된다 (분리 왕복의 '적용됨 but 점수 없음' / total≠Σ버킷 차단)
    await svc.applyScoringEvent(fx.eventId, { id: 9001, teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 120 });
    await svc.applyScoringEvent(fx.eventId, { id: 9002, teamId: fx.teamA.id, type: 'RULE_EFFECT', pointsDelta: -20 });
    await svc.applyScoringEvent(fx.eventId, { id: 9003, teamId: fx.teamA.id, type: 'KOTH_HOLD', pointsDelta: 50 });
    // 팀 없는 이벤트 — 게이트만 기록, 점수 증분 없음
    await svc.applyScoringEvent(fx.eventId, { id: 9004, teamId: null, type: 'PHASE_BONUS', pointsDelta: 77 });

    const scoreA = Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamA.id));
    expect(scoreA).toBe(150); // 120 - 20 + 50
    const bd = await redis.hgetall(`lb:${fx.eventId}:bd:${fx.teamA.id}`);
    // 무결성 불변식: total === Σ버킷 (증분 Redis 경로에서 성립)
    const sumBuckets = Object.entries(bd).reduce((acc, [, v]) => acc + Number(v), 0);
    expect(sumBuckets).toBe(scoreA);
    expect(Number(bd.jeopardy)).toBe(120);
    expect(Number(bd.penalty)).toBe(-20); // RULE_EFFECT 음수 → penalty
    expect(Number(bd.koth)).toBe(50);

    // 멱등: 같은 이벤트 id 재반영 — Lua 게이트(SADD 0)로 skip, 점수 불변
    await svc.applyScoringEvent(fx.eventId, { id: 9001, teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 120 });
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamA.id))).toBe(150);

    // 팀 없는 이벤트(9004, delta 77)는 총점에 미합산 — zscore 부재 확인
    expect(await redis.zscore(`lb:${fx.eventId}:scores`, 'teamless-sentinel')).toBeNull();
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamA.id))).toBe(150);
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });

  it('getLeaderboard: 랭킹 + 동점 teamId 결정적 처리 + myTeam', async () => {
    const fx = await seedFixture('rank');
    const svc = createLeaderboardService(redis, db);
    // teamA 300, teamB 200, teamC 200 (동점)
    await svc.applyScoringEvent(fx.eventId, { id: 20, teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 300 });
    await svc.applyScoringEvent(fx.eventId, { id: 21, teamId: fx.teamB.id, type: 'FLAG_SOLVED', pointsDelta: 200 });
    await svc.applyScoringEvent(fx.eventId, { id: 22, teamId: fx.teamC.id, type: 'FLAG_SOLVED', pointsDelta: 200 });

    const lb = await svc.getLeaderboard(fx.eventSlug, fx.teamC.id);
    expect(lb.entries).toHaveLength(3);
    expect(lb.entries[0].total).toBe(300);
    expect(lb.entries[0].rank).toBe(1);
    expect(lb.entries[1].total).toBe(200);
    expect(lb.entries[1].rank).toBe(2);
    expect(lb.entries[2].total).toBe(200);
    expect(lb.entries[2].rank).toBe(3);
    // 동점(200) 2개 팀은 teamId 오름차순 규칙을 따라야 함
    const tiedExpected = [lb.entries[1], lb.entries[2]]
      .slice()
      .sort((a, b) => (a.teamId < b.teamId ? -1 : a.teamId > b.teamId ? 1 : 0));
    expect(lb.entries[1].teamId).toBe(tiedExpected[0].teamId);
    expect(lb.entries[2].teamId).toBe(tiedExpected[1].teamId);
    // 팀 메타 + 분해
    expect(lb.entries[0].teamSlug).toBe('rank-a');
    expect(lb.entries[0].teamName).toBe('Alpha Team');
    expect(lb.entries[0].breakdown.jeopardy).toBe(300);
    // myTeam — teamC와 동점이므로 rank는 teamId tiebreak 결과와 일치해야 함 (entries와 동일 엔트리)
    expect(lb.myTeam?.teamId).toBe(fx.teamC.id);
    expect(lb.myTeam).toEqual(lb.entries.find((e) => e.teamId === fx.teamC.id));
    expect(lb.updatedAt).toBeTruthy();
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });

  it('getLeaderboard: 존재하지 않는 slug → 빈 결과', async () => {
    const svc = createLeaderboardService(redis, db);
    const lb = await svc.getLeaderboard(uniqueSlug('missing'));
    expect(lb.entries).toEqual([]);
    expect(lb.myTeam).toBeNull();
    expect(lb.updatedAt).toBeTruthy();
  });

  it('getLeaderboard: 점수 없는 팀도 0점으로 노출, 점수 부여 후 갱신 (M1 gap)', async () => {
    const fx = await seedFixture('myteam');
    const svc = createLeaderboardService(redis, db);
    await svc.applyScoringEvent(fx.eventId, { id: 30, teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 100 });
    await svc.applyScoringEvent(fx.eventId, { id: 31, teamId: fx.teamB.id, type: 'FLAG_SOLVED', pointsDelta: 50 });
    // M1 gap: teamC는 아직 채점 이벤트가 없음 — 0점으로 리더보드에 노출되고
    // myTeam도 즉시 반환되어야 한다 (읽기 시점 ZADD NX 시드).
    const lb1 = await svc.getLeaderboard(fx.eventSlug, fx.teamC.id);
    expect(lb1.entries).toHaveLength(3);
    expect(lb1.myTeam?.teamId).toBe(fx.teamC.id);
    expect(lb1.myTeam?.total).toBe(0);
    await svc.applyScoringEvent(fx.eventId, { id: 32, teamId: fx.teamC.id, type: 'FLAG_SOLVED', pointsDelta: 10 });
    const lb2 = await svc.getLeaderboard(fx.eventSlug, fx.teamC.id);
    expect(lb2.myTeam?.teamId).toBe(fx.teamC.id);
    expect(lb2.myTeam?.total).toBe(10);
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });

  it('getLeaderboard: 채점 이벤트가 없어도 전 팀 0점으로 노출 (M1 gap)', async () => {
    const fx = await seedFixture('zero');
    const svc = createLeaderboardService(redis, db);
    // 아무 채점 이벤트도 없이 바로 조회 — 읽기 시점 시드로 전 팀 노출
    const lb = await svc.getLeaderboard(fx.eventSlug);
    expect(lb.entries).toHaveLength(3);
    expect(lb.entries.every((e) => e.total === 0)).toBe(true);
    expect(lb.entries.map((e) => e.rank)).toEqual([1, 2, 3]);
    // 전 팀 동점(0) → teamId 오름차순 결정적 tiebreak
    const expectedOrder = [fx.teamA.id, fx.teamB.id, fx.teamC.id].sort();
    expect(lb.entries.map((e) => e.teamId)).toEqual(expectedOrder);
    // 팀 메타(slug/name) 해석 — ZSET 시드와 무관하게 DB 메타 사용
    const c = lb.entries.find((e) => e.teamId === fx.teamC.id);
    expect(c?.teamSlug).toBe('zero-c');
    expect(c?.teamName).toBe('Charlie Team');
    // 시드 후 ZSET에 전 팀 존재 (0점)
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamC.id))).toBe(0);
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });

  it('restoreFromLedger: 원장 이벤트 없는 팀도 0점 시드 (멱등 리플레이, M1 gap)', async () => {
    const fx = await seedFixture('zrest');
    const svc = createLeaderboardService(redis, db);
    // teamA에만 원장 이벤트 1건 적재
    await db.insert(scoringEvents).values({
      eventId: fx.eventId,
      teamId: fx.teamA.id,
      type: 'FLAG_SOLVED',
      source: 'native',
      pointsDelta: 100,
      idempotencyKey: `${fx.eventId}:zrest-1`,
      subject: {},
    });

    await svc.restoreFromLedger(fx.eventId);
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamA.id))).toBe(100);
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamB.id))).toBe(0);
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamC.id))).toBe(0);

    // 재복원 멱등 (ADR-004 리플레이 동일성) — 점수 보존 + 전 팀 유지
    await svc.restoreFromLedger(fx.eventId);
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamA.id))).toBe(100);
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamB.id))).toBe(0);

    // 리더보드 뷰에도 전 팀 포함
    const lb = await svc.getLeaderboard(fx.eventSlug);
    const byId = new Map(lb.entries.map((e) => [e.teamId, e.total]));
    expect(byId.get(fx.teamA.id)).toBe(100);
    expect(byId.get(fx.teamB.id)).toBe(0);
    expect(byId.get(fx.teamC.id)).toBe(0);
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });

  it('snapshot: score_snapshots upsert (총점/분해/랭크)', async () => {
    const fx = await seedFixture('snap');
    const svc = createLeaderboardService(redis, db);
    await svc.applyScoringEvent(fx.eventId, { id: 40, teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 250 });
    await svc.applyScoringEvent(fx.eventId, { id: 41, teamId: fx.teamB.id, type: 'AD_ATTACK_POINT', pointsDelta: 75 });
    await svc.snapshot(fx.eventId);

    let rows = await db.select().from(scoreSnapshots).where(eq(scoreSnapshots.eventId, fx.eventId));
    expect(rows).toHaveLength(2);
    const snapA = rows.find((r) => r.teamId === fx.teamA.id);
    expect(snapA?.total).toBe(250);
    expect(snapA?.rank).toBe(1);
    expect((snapA?.breakdown as Record<string, number>).jeopardy).toBe(250);
    const snapB = rows.find((r) => r.teamId === fx.teamB.id);
    expect(snapB?.total).toBe(75);
    expect(snapB?.rank).toBe(2);

    // 점수 추가 후 재스냅샷 → upsert (행 수 불변, 값 갱신, 랭크 재계산)
    await svc.applyScoringEvent(fx.eventId, { id: 42, teamId: fx.teamB.id, type: 'KOTH_HOLD', pointsDelta: 200 });
    await svc.snapshot(fx.eventId);
    rows = await db.select().from(scoreSnapshots).where(eq(scoreSnapshots.eventId, fx.eventId));
    expect(rows).toHaveLength(2);
    const snapB2 = rows.find((r) => r.teamId === fx.teamB.id);
    expect(snapB2?.total).toBe(275); // 75 + 200 → A(250)보다 1위
    expect(snapB2?.rank).toBe(1);
    expect((snapB2?.breakdown as Record<string, number>).koth).toBe(200);
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });

  it('restoreFromLedger: 원장에서 Redis 집계 재구축 (리플레이 동일성)', async () => {
    const fx = await seedFixture('restore');
    const svc = createLeaderboardService(redis, db);
    // 원장에 직접 적재 (Stream B 구현 의존 없이 리플레이 검증)
    const ledger = [
      { teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 100, key: 'r1' },
      { teamId: fx.teamA.id, type: 'FIRST_BLOOD', pointsDelta: 50, key: 'r2' },
      { teamId: fx.teamB.id, type: 'AD_DEFENSE_POINT', pointsDelta: 30, key: 'r3' },
      { teamId: null, type: 'PHASE_BONUS', pointsDelta: 999, key: 'r4' }, // 팀 없음 → 총점 제외
      { teamId: fx.teamC.id, type: 'DECAY_APPLY', pointsDelta: -40, key: 'r5' },
    ];
    for (const row of ledger) {
      await db.insert(scoringEvents).values({
        eventId: fx.eventId,
        teamId: row.teamId,
        type: row.type,
        source: 'native',
        pointsDelta: row.pointsDelta,
        idempotencyKey: `${fx.eventId}:${row.key}`,
        subject: {},
      });
    }

    await svc.restoreFromLedger(fx.eventId);
    // 기대: A = 150 (jeopardy), B = 30 (defense), C = -40 (penalty)
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamA.id))).toBe(150);
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamB.id))).toBe(30);
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamC.id))).toBe(-40);
    const bdA = await redis.hgetall(`lb:${fx.eventId}:bd:${fx.teamA.id}`);
    expect(Number(bdA.jeopardy)).toBe(150);
    const bdC = await redis.hgetall(`lb:${fx.eventId}:bd:${fx.teamC.id}`);
    expect(Number(bdC.penalty)).toBe(-40);

    // 재실행 멱등: 같은 결과
    await svc.restoreFromLedger(fx.eventId);
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamA.id))).toBe(150);

    // restore 후에도 라이브 반영 동작 (신규 이벤트는 멱등 게이트 통과)
    await svc.applyScoringEvent(fx.eventId, { id: 9999, teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 25 });
    expect(Number(await redis.zscore(`lb:${fx.eventId}:scores`, fx.teamA.id))).toBe(175);

    // 랭킹 뷰 일관성: A(175) > B(30) > C(-40)
    const lb = await svc.getLeaderboard(fx.eventSlug);
    expect(
      lb.entries.map((e) => [e.teamSlug, e.total, e.rank]),
    ).toEqual([
      ['restore-a', 175, 1],
      ['restore-b', 30, 2],
      ['restore-c', -40, 3],
    ]);
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });

  it('startSnapshotScheduler: 주기적 snapshot → score_snapshots 반영 + stop 정리', async () => {
    const fx = await seedFixture('sched');
    const svc = createLeaderboardService(redis, db);
    await svc.applyScoringEvent(fx.eventId, { id: 50, teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 120 });

    const errors: unknown[] = [];
    const sched = startSnapshotScheduler(svc, fx.eventId, 50, (e) => errors.push(e));
    try {
      const q = () =>
        db.select().from(scoreSnapshots).where(eq(scoreSnapshots.eventId, fx.eventId));
      // 첫 주기: 스냅샷 행 생성
      await waitFor(q, (rows) => rows.length === 1, 3000);
      const first = await q();
      expect(first[0].total).toBe(120);
      expect(first[0].rank).toBe(1);

      // 점수 추가 → 다음 주기 스냅샷이 갱신 (upsert)
      await svc.applyScoringEvent(fx.eventId, { id: 51, teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 30 });
      await waitFor(q, (rows) => rows[0]?.total === 150, 3000);
      expect(errors).toHaveLength(0);
    } finally {
      sched.stop();
    }

    // stop 이후에는 Redis 변경이 DB에 반영되지 않음
    await svc.applyScoringEvent(fx.eventId, { id: 52, teamId: fx.teamA.id, type: 'FLAG_SOLVED', pointsDelta: 999 });
    await new Promise((r) => setTimeout(r, 250));
    const after = await db
      .select()
      .from(scoreSnapshots)
      .where(eq(scoreSnapshots.eventId, fx.eventId));
    expect(after[0].total).toBe(150);
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });

  it('resolveEvent / challengeExists: WS submit 검증용 부가 메서드', async () => {
    const fx = await seedFixture('resolve');
    const svc = createLeaderboardService(redis, db);
    await db.insert(challenges).values({
      eventId: fx.eventId,
      slug: 'hello-ctf',
      title: 'Hello CTF',
      description: 'd',
      category: 'warmup',
      points: 100,
      config: {},
      createdBy: userId,
    });
    const ev = await svc.resolveEvent(fx.eventSlug);
    expect(ev?.id).toBe(fx.eventId);
    expect(await svc.challengeExists(fx.eventId, 'hello-ctf')).toBe(true);
    expect(await svc.challengeExists(fx.eventId, 'nope')).toBe(false);
    expect(await svc.resolveEvent(uniqueSlug('none'))).toBeNull();
    // 시드 config({}) → submissionsPerMin undefined (WS는 opts 기본값 사용)
    expect(ev?.submissionsPerMin).toBeUndefined();
    // 이벤트 config의 rateLimits.submissionsPerMinPerTeam → resolveEvent로 노출
    await db
      .update(events)
      .set({ config: { rateLimits: { submissionsPerMinPerTeam: 42 } } })
      .where(eq(events.id, fx.eventId));
    const ev2 = await svc.resolveEvent(fx.eventSlug);
    expect(ev2?.submissionsPerMin).toBe(42);
    await cleanupEventRedis(redis, fx.eventId, fx.eventSlug);
  });
});