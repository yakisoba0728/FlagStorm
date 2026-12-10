/**
 * 리더보드 집계 서비스 — Redis 증분 집계 + Postgres 스냅샷 (ADR-004).
 *
 * Redis 키 (docs/03-data-model.md §2):
 * - `lb:{eventId}:scores`          sorted set (member=teamId, score=총점)
 * - `lb:{eventId}:bd:{teamId}`     hash (버킷별 점수 분해)
 * - `lb:{eventId}:applied`         set (멱등성: 반영된 채점 이벤트 id)
 *
 * 집계의 단일 진원지는 채점 원장(scoring_events)이며, Redis는 파생 뷰다.
 * restoreFromLedger로 언제든 원장에서 재구축 가능 (NFR-2 리플레이 동일성).
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Redis } from 'ioredis';

/** 파이프라인 타입 — ioredis 명명 export 회피 (pipeline() 반환값에서 추출) */
type RedisPipeline = ReturnType<Redis['pipeline']>;
import type { LeaderboardEntry, ScoreBreakdown } from '@flagstorm/shared';
import {
  challenges,
  events,
  phases,
  scoreSnapshots,
  scoringEvents,
  teams,
} from '../db/schema.js';
import { computeRank, EMPTY_BREAKDOWN, scoringTypeToBucket } from './helpers.js';
import type { LeaderboardService, RealtimePublisher } from './types.js';

/** 리더보드 서비스 추가 메서드 — WS/API 계층이 slug→id 해석에 사용 (계약 확장, 하위 호환) */
export interface LeaderboardExtras {
  /**
   * 이벤트 slug → {id, slug, submissionsPerMin?}. 없으면 null.
   * submissionsPerMin은 이벤트 config의 rateLimits.submissionsPerMinPerTeam
   * (WS submit 레이트 리밋용) — 없으면 undefined.
   */
  resolveEvent(
    eventSlug: string,
  ): Promise<{ id: string; slug: string; submissionsPerMin?: number } | null>;
  /** 이벤트 내 문제 슬러그 존재 여부 (WS submit 검증용) */
  challengeExists(eventId: string, challengeSlug: string): Promise<boolean>;
}

/**
 * 페이즈별 리더보드 확장 (M4 T7, §5.3) — 하이브리드 이벤트용 선택 메서드.
 * 점수 산출 근거는 시간 창 원장 폴드(진실 원천: scoring_events — ADR-004
 * 리플레이 동일성). Redis 증분 페이즈 키 대신 쿼리 타임 폴드를 쓰는 이유:
 * - 채점 경로 호출자(제출/언덕/워커) 전부에 phaseSlug 스탬핑을 요구하지 않는다.
 * - 같은 원장에서 재현 가능 (§3.4 스냅샷과 동일한 진실 원천).
 */
export interface PhaseLeaderboardExtras {
  /**
   * 페이즈별 리더보드 — 시간 창 [startedAt, endedAt(또는 now)] 원장 폴드.
   * upcoming 페이즈는 빈 항목. 이벤트/페이즈 미발견 시 빈 결과(phaseId null).
   */
  getPhaseLeaderboard(
    eventSlug: string,
    phaseSlug: string,
    myTeamId?: string,
  ): Promise<{
    updatedAt: string;
    entries: LeaderboardEntry[];
    myTeam: LeaderboardEntry | null;
    phaseId: string | null;
    phaseSlug: string;
  }>;
  /** 이벤트의 현재 진행 중(active) 페이즈 — 여러 개면 order 최솟값 (없으면 null) */
  getActivePhase(
    eventSlug: string,
  ): Promise<{ id: string; slug: string; name: string } | null>;
}

export type LeaderboardServiceFull = LeaderboardService &
  LeaderboardExtras &
  PhaseLeaderboardExtras;

/**
 * 페이즈별 리더보드를 발행한다 (M4 §5.3 — WS phaseId).
 * 채점 경로(제출/전이/워커)가 페이즈 점수 갱신 후 호출: 서비스에서 페이즈
 * 리더보드를 조회해 publisher.publishLeaderboard(slug, entries, phaseId)로
 * 브로드캐스트한다. 서비스가 페이즈 메서드를 제공하지 않으면 no-op (호환).
 */
export async function publishPhaseLeaderboard(
  service: LeaderboardService,
  publisher: RealtimePublisher,
  eventSlug: string,
  phaseSlug: string,
  myTeamId?: string,
): Promise<void> {
  const extras = service as Partial<PhaseLeaderboardExtras>;
  if (!extras.getPhaseLeaderboard) return;
  const lb = await extras.getPhaseLeaderboard(eventSlug, phaseSlug, myTeamId);
  await publisher.publishLeaderboard(eventSlug, lb.entries, lb.phaseId ?? undefined);
}

/**
 * 채점 파이프라인 공통 헬퍼는 api/helpers.ts의 persistAndPublishScoringEvents
 * (코드 품질 H1 — 원장 append → applyScoringEvent 루프 → getLeaderboard →
 * publishLeaderboard)가 단일 경로다. 이 모듈은 그 헬퍼가 소비하는 원자
 * 증분 원시작(applyScoringEvent, 무결성 H1 Lua)과 발행 원시작을 제공한다.
 */

/** 주기적 snapshot 스케줄러 핸들 — ADR-004 "Redis 증분 + Postgres 스냅샷" 런타임 */
export interface SnapshotScheduler {
  /** interval 타이머 정리 (종료 시 호출) */
  stop(): void;
}

/**
 * Redis 집계를 주기적으로 score_snapshots에 플러시한다 (내구성).
 * 부트스트랩(index.ts)에서는 이벤트별 restoreFromLedger 1회 호출 후
 * 이 스케줄러를 와이어링한다. snapshot 실패는 프로세스를 죽이지 않고
 * onError로 보고된다.
 */
export function startSnapshotScheduler(
  service: LeaderboardService,
  eventId: string,
  intervalMs = 60_000,
  onError: (err: unknown) => void = (err) =>
    console.error('[realtime] snapshot failed', err),
): SnapshotScheduler {
  const timer = setInterval(() => {
    void service.snapshot(eventId).catch(onError);
  }, intervalMs);
  // 우아한 종료 시 이벤트 루프를 잡지 않는다 (서버 실행 중엔 정상 발화)
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

const scoresKey = (eventId: string) => `lb:${eventId}:scores`;
const appliedKey = (eventId: string) => `lb:${eventId}:applied`;
const bdKey = (eventId: string, teamId: string) => `lb:${eventId}:bd:${teamId}`;

/**
 * 채점 증분 명령 — ZINCRBY(총점) + HINCRBYFLOAT(버킷 분해)를 파이프라인에 추가.
 * 팀 없는 이벤트(개인전 시스템 이벤트 등)는 총점에 집계하지 않는다 (no-op).
 * restoreFromLedger(청크 리플레이) 전용 — 단건 hot path는 APPLY_SCORING_LUA가
 * 게이트 포함 원자로 처리한다. (리플레이는 멱등 전체 재구축이라 행당 원자성
 * 불필요 — 중단 시 restoreFromLedger 재실행으로 복구.)
 */
function addScoreIncrements(
  pipe: RedisPipeline,
  eventId: string,
  ev: { teamId: string | null; type: string; pointsDelta: number },
): void {
  if (!ev.teamId) return;
  const bucket = scoringTypeToBucket(ev.type, ev.pointsDelta);
  const delta = String(ev.pointsDelta);
  pipe.zincrby(scoresKey(eventId), delta, ev.teamId);
  pipe.hincrbyfloat(bdKey(eventId, ev.teamId), bucket, delta);
}

/**
 * 채점 반영 원자 스크립트 (무결성 H1) — 멱등 게이트(SADD) + 총점(ZINCRBY) +
 * 버킷 분해(HINCRBYFLOAT)를 단일 EVAL로 원자 커밋한다.
 *
 * 분리 왕복의 실패 모드 차단:
 * - A: SADD 후 인크리먼트 전 크래시 → '적용됨' 표시 but 점수 없음 (재시도는
 *   게이트 0으로 skip → 점수 영구 유실, 전체 리스토어 전까지).
 * - B: ZINCRBY 성공, HINCRBYFLOAT 실패 → total ≠ Σbreakdown 불변식 위반.
 *
 * KEYS[1]=applied set, KEYS[2]=scores zset, KEYS[3]=bd hash
 * ARGV[1]=이벤트 id, ARGV[2]=teamId('' = 팀 없음), ARGV[3]=delta, ARGV[4]=버킷
 * 반환: 1=적용됨, 0=이미 적용됨 (멱등 skip)
 */
const APPLY_SCORING_LUA = `
if redis.call('SADD', KEYS[1], ARGV[1]) == 0 then
  return 0
end
if ARGV[2] ~= '' then
  redis.call('ZINCRBY', KEYS[2], ARGV[3], ARGV[2])
  redis.call('HINCRBYFLOAT', KEYS[3], ARGV[4], ARGV[3])
end
return 1
`;

/** HGETALL×N 파이프라인 실행 → 팀별 ScoreBreakdown (버킷별) */
async function fetchBreakdowns(
  redis: Redis,
  eventId: string,
  teamIds: string[],
): Promise<Map<string, ScoreBreakdown>> {
  const pipe = redis.pipeline();
  for (const teamId of teamIds) pipe.hgetall(bdKey(eventId, teamId));
  // 빈 파이프라인은 exec()이 null을 반환할 수 있다 — 빈 배열로 정규화
  const results = (await pipe.exec()) ?? [];
  const out = new Map<string, ScoreBreakdown>();
  teamIds.forEach((teamId, i) => {
    const [err, raw] = results[i] ?? [null, {}];
    if (err) throw err;
    out.set(teamId, parseBreakdown((raw ?? {}) as Record<string, string>));
  });
  return out;
}

/** 리더보드 상한 (ZREVRANGE 0..99) */
const LEADERBOARD_LIMIT = 100;

/** HGETALL 결과 → ScoreBreakdown (누락 버킷은 0) */
function parseBreakdown(h: Record<string, string>): ScoreBreakdown {
  const b: ScoreBreakdown = { ...EMPTY_BREAKDOWN };
  for (const [k, v] of Object.entries(h)) {
    if (k in b) {
      const n = Number(v);
      b[k as keyof ScoreBreakdown] = Number.isFinite(n) ? n : 0;
    }
  }
  return b;
}

/** ZREVRANGE WITHSCORES 평탄 배열 → {teamId, total} 쌍 */
function parseScorePairs(raw: string[]): Array<{ teamId: string; total: number }> {
  const pairs: Array<{ teamId: string; total: number }> = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    pairs.push({ teamId: raw[i], total: Number(raw[i + 1]) });
  }
  // 결정적 순서: total 내림차순, 동점이면 teamId 오름차순
  pairs.sort((a, b) => b.total - a.total || (a.teamId < b.teamId ? -1 : a.teamId > b.teamId ? 1 : 0));
  return pairs;
}

export function createLeaderboardService<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(redis: Redis, db: NodePgDatabase<TSchema>): LeaderboardServiceFull {
  async function applyScoringEvent(
    eventId: string,
    ev: { teamId: string | null; type: string; pointsDelta: number; id: number },
  ): Promise<void> {
    // 무결성 H1: 게이트(SADD 멱등) + 점수 증분을 단일 Lua EVAL로 원자 반영 —
    // 크래시 시 '적용됨 but 점수 없음'(재시도 skip으로 영구 유실)과
    // total ≠ Σbreakdown 위반을 모두 차단. 왕복도 3→1 (NFR-1).
    const teamId = ev.teamId ?? '';
    await redis.eval(
      APPLY_SCORING_LUA,
      3,
      appliedKey(eventId),
      scoresKey(eventId),
      bdKey(eventId, teamId),
      String(ev.id),
      teamId,
      String(ev.pointsDelta),
      scoringTypeToBucket(ev.type, ev.pointsDelta),
    );
  }

  /**
   * 이벤트의 전 팀을 ZSET에 0점으로 시드한다 (M1 gap — 채점 이벤트가 없는
   * 팀도 리더보드에 노출). ZADD NX는 멱등이라 기존 점수를 덮어쓰지 않으며,
   * 재호출·원장 리플레이에도 안전하다 (ADR-004 리플레이 동일성).
   */
  async function seedZeroScoreTeams(eventId: string): Promise<void> {
    const rows = await db
      .select({ id: teams.id })
      .from(teams)
      .where(eq(teams.eventId, eventId));
    if (rows.length === 0) return;
    const args: Array<string | number> = ['NX'];
    for (const row of rows) args.push(0, row.id);
    await redis.zadd(scoresKey(eventId), ...args);
  }

  async function buildEntry(
    eventId: string,
    teamId: string,
    total: number,
    rank: number,
  ): Promise<LeaderboardEntry> {
    const bd = parseBreakdown(await redis.hgetall(bdKey(eventId, teamId)));
    // 팀 메타 (slug/name) 조회 — 행이 없으면 teamId 폴백
    const rows = await db
      .select({ id: teams.id, slug: teams.slug, name: teams.name })
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.eventId, eventId)))
      .limit(1);
    const meta = rows[0];
    return {
      rank,
      teamId,
      teamSlug: meta?.slug ?? teamId,
      teamName: meta?.name ?? teamId,
      total,
      breakdown: bd,
    };
  }

  return {
    applyScoringEvent,

    async getLeaderboard(eventSlug, myTeamId) {
      const evRows = await db
        .select({ id: events.id, slug: events.slug })
        .from(events)
        .where(eq(events.slug, eventSlug))
        .limit(1);
      const ev = evRows[0];
      if (!ev) {
        // 이벤트 없음: 계약상 null 반환 대신 빈 결과 (types.ts 불변)
        return { updatedAt: new Date().toISOString(), entries: [], myTeam: null };
      }
      const eventId = ev.id;

      // M1 gap: 점수 없는 팀도 리더보드에 노출 — 읽기 시점에 전 팀을 0점으로
      // 시드(자가 치유). ZADD NX 멱등: 기존 점수 보존, 매 읽기 재실행 안전.
      await seedZeroScoreTeams(eventId);

      const raw = await redis.zrevrange(scoresKey(eventId), 0, LEADERBOARD_LIMIT - 1, 'WITHSCORES');
      const pairs = parseScorePairs(raw);
      const ranks = computeRank(pairs);

      // 팀 메타 일괄 조회 (N+1 방지)
      const teamRows = await db
        .select({ id: teams.id, slug: teams.slug, name: teams.name })
        .from(teams)
        .where(eq(teams.eventId, eventId));
      const metaById = new Map(teamRows.map((t) => [t.id, t]));

      // 팀별 버킷 분해 HGETALL×N — 파이프라인 1왕복으로 N+1 제거 (NFR-1)
      const bds = await fetchBreakdowns(redis, eventId, pairs.map((p) => p.teamId));

      const entries: LeaderboardEntry[] = [];
      for (const [i, p] of pairs.entries()) {
        const meta = metaById.get(p.teamId);
        entries.push({
          rank: ranks[i],
          teamId: p.teamId,
          teamSlug: meta?.slug ?? p.teamId,
          teamName: meta?.name ?? p.teamId,
          total: p.total,
          breakdown: bds.get(p.teamId)!,
        });
      }

      let myTeam: LeaderboardEntry | null = entries.find((e) => e.teamId === myTeamId) ?? null;
      if (myTeamId && !myTeam) {
        // 상위 N 밖이어도 집단에 있으면 항목 구성 (랭크는 ZREVRANK 기준 근사치)
        const score = await redis.zscore(scoresKey(eventId), myTeamId);
        if (score !== null) {
          const rank = (await redis.zrevrank(scoresKey(eventId), myTeamId)) ?? 0;
          myTeam = await buildEntry(eventId, myTeamId, Number(score), rank + 1);
        }
      }

      return { updatedAt: new Date().toISOString(), entries, myTeam };
    },

    async snapshot(eventId) {
      const raw = await redis.zrevrange(scoresKey(eventId), 0, -1, 'WITHSCORES');
      const pairs = parseScorePairs(raw);
      if (pairs.length === 0) return;
      const ranks = computeRank(pairs);
      const takenAt = new Date();
      // 팀별 버킷 분해 HGETALL×N — 파이프라인 1왕복 (N+1 제거)
      const bds = await fetchBreakdowns(redis, eventId, pairs.map((p) => p.teamId));
      // 전 팀을 단일 INSERT ... ON CONFLICT upsert로 플러시 (행당 1문장이아님)
      await db
        .insert(scoreSnapshots)
        .values(
          pairs.map((p, i) => ({
            eventId,
            teamId: p.teamId,
            total: Math.round(p.total),
            breakdown: bds.get(p.teamId)!,
            rank: ranks[i],
            takenAt,
          })),
        )
        .onConflictDoUpdate({
          target: [scoreSnapshots.eventId, scoreSnapshots.teamId],
          set: {
            total: sql`excluded.total`,
            breakdown: sql`excluded.breakdown`,
            rank: sql`excluded.rank`,
            takenAt: sql`excluded.taken_at`,
          },
        });
    },

    async restoreFromLedger(eventId) {
      // 기존 집계 전체 초기화 후 원장 리플레이
      await redis.del(scoresKey(eventId), appliedKey(eventId));
      // 버킷 해시는 팀 수만큼 존재 — SCAN으로 정리 (zset에 남은 미정의 팀 포함)
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(
          cursor,
          'MATCH',
          `lb:${eventId}:bd:*`,
          'COUNT',
          200,
        );
        cursor = next;
        if (keys.length > 0) await redis.del(...keys);
      } while (cursor !== '0');

      const rows = await db
        .select()
        .from(scoringEvents)
        .where(eq(scoringEvents.eventId, eventId))
        .orderBy(asc(scoringEvents.id));
      // 리플레이: 행당 SADD(멱등 게이트 집합 재확보) + 점수 증분 — 청크 파이프라인으로
      // 왕복 절감 (부트스트랩 대형 원장 기준 행당 3왕복 → 청크당 1왕복).
      // applied 집합은 방금 비웠으므로 전 행이 신규 — applyScoringEvent와 동일 의미.
      const REPLAY_CHUNK = 500;
      for (let i = 0; i < rows.length; i += REPLAY_CHUNK) {
        const pipe = redis.pipeline();
        for (const row of rows.slice(i, i + REPLAY_CHUNK)) {
          pipe.sadd(appliedKey(eventId), String(row.id));
          addScoreIncrements(pipe, eventId, row);
        }
        await pipe.exec();
      }
      // M1 gap: 원장에 이벤트가 없는 팀도 0점으로 시드 — 리플레이 후에도
      // 전 팀이 노출된다. ZADD NX 멱등이라 재복원(리플레이)에도 안전 (ADR-004).
      await seedZeroScoreTeams(eventId);
    },

    async resolveEvent(eventSlug) {
      const rows = await db
        .select({ id: events.id, slug: events.slug, config: events.config })
        .from(events)
        .where(eq(events.slug, eventSlug))
        .limit(1);
      const ev = rows[0];
      if (!ev) return null;
      // events.config(jsonb) → rateLimits.submissionsPerMinPerTeam 추출
      const cfg = ev.config as { rateLimits?: { submissionsPerMinPerTeam?: unknown } } | null;
      const raw = cfg?.rateLimits?.submissionsPerMinPerTeam;
      const submissionsPerMin =
        typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
      return { id: ev.id, slug: ev.slug, submissionsPerMin };
    },

    async challengeExists(eventId, challengeSlug) {
      const rows = await db
        .select({ id: challenges.id })
        .from(challenges)
        .where(and(eq(challenges.eventId, eventId), eq(challenges.slug, challengeSlug)))
        .limit(1);
      return rows.length > 0;
    },

    // ── M4 T7: 페이즈별 리더보드 (§5.3 — 시간 창 원장 폴드) ──────────

    async getActivePhase(eventSlug) {
      const evRows = await db
        .select({ id: events.id })
        .from(events)
        .where(eq(events.slug, eventSlug))
        .limit(1);
      const ev = evRows[0];
      if (!ev) return null;
      const rows = await db
        .select({ id: phases.id, slug: phases.slug, name: phases.name })
        .from(phases)
        .where(and(eq(phases.eventId, ev.id), eq(phases.status, 'active')))
        .orderBy(asc(phases.order), asc(phases.slug))
        .limit(1);
      const row = rows[0];
      return row ? { id: row.id, slug: row.slug, name: row.name } : null;
    },

    async getPhaseLeaderboard(eventSlug, phaseSlug, myTeamId) {
      const empty = {
        updatedAt: new Date().toISOString(),
        entries: [] as LeaderboardEntry[],
        myTeam: null as LeaderboardEntry | null,
        phaseId: null as string | null,
        phaseSlug,
      };
      const evRows = await db
        .select({ id: events.id, slug: events.slug })
        .from(events)
        .where(eq(events.slug, eventSlug))
        .limit(1);
      const ev = evRows[0];
      if (!ev) return empty;
      const phaseRows = await db
        .select()
        .from(phases)
        .where(and(eq(phases.eventId, ev.id), eq(phases.slug, phaseSlug)))
        .limit(1);
      const phase = phaseRows[0];
      if (!phase) return empty;

      // upcoming: 아직 점수 없음 (빈 항목 — 관전 화면이 빈 표를 그리도록)
      if (phase.status === 'upcoming') {
        return { ...empty, phaseId: phase.id };
      }

      // 시간 창: [startedAt(또는 예정/생성), endedAt(완료) 또는 now(진행 중)]
      const startedAt = phase.startedAt ?? phase.scheduledStartAt ?? phase.createdAt;
      const endedAt = phase.endedAt ?? new Date();
      const rows = await db
        .select({
          teamId: scoringEvents.teamId,
          type: scoringEvents.type,
          pointsDelta: scoringEvents.pointsDelta,
        })
        .from(scoringEvents)
        .where(
          and(
            eq(scoringEvents.eventId, ev.id),
            // 반개구간 [startedAt, endedAt) — 인접 페이즈가 경계 instant를 공유
            // (페이즈 N 종료 == 페이즈 N+1 시작)할 때 이벤트를 한 페이즈에만
            // 계상해 이중 계상을 막는다.
            sql`${scoringEvents.createdAt} >= ${startedAt}`,
            sql`${scoringEvents.createdAt} < ${endedAt}`,
          ),
        )
        .orderBy(asc(scoringEvents.id));

      // 팀별 폴드 (정수 합산 — 결정적)
      const byTeam = new Map<
        string,
        { total: number; breakdown: ScoreBreakdown }
      >();
      for (const row of rows) {
        if (!row.teamId) continue;
        let acc = byTeam.get(row.teamId);
        if (!acc) {
          acc = { total: 0, breakdown: { ...EMPTY_BREAKDOWN } };
          byTeam.set(row.teamId, acc);
        }
        acc.total += row.pointsDelta;
        const bucket = scoringTypeToBucket(row.type, row.pointsDelta);
        acc.breakdown[bucket] = (acc.breakdown[bucket] ?? 0) + row.pointsDelta;
      }

      // 팀 메타 일괄 조회 (N+1 방지 — getLeaderboard와 동일 패턴)
      const teamRows = await db
        .select({ id: teams.id, slug: teams.slug, name: teams.name })
        .from(teams)
        .where(eq(teams.eventId, ev.id));
      const metaById = new Map(teamRows.map((t) => [t.id, t]));

      // M1 gap: 시간 창 내 채점 이벤트가 없는 팀도 0점으로 노출 — 메인
      // 리더보드와 동일한 불변식(전 팀 표시)을 페이즈 뷰에 반영한다.
      for (const team of metaById.values()) {
        if (!byTeam.has(team.id)) {
          byTeam.set(team.id, { total: 0, breakdown: { ...EMPTY_BREAKDOWN } });
        }
      }

      const pairs = [...byTeam.entries()].map(([teamId, acc]) => ({
        teamId,
        total: acc.total,
      }));
      const ranks = computeRank(pairs);

      const entries: LeaderboardEntry[] = pairs.map((p, i) => {
        const acc = byTeam.get(p.teamId)!;
        const meta = metaById.get(p.teamId);
        return {
          rank: ranks[i],
          teamId: p.teamId,
          teamSlug: meta?.slug ?? p.teamId,
          teamName: meta?.name ?? p.teamId,
          total: p.total,
          breakdown: acc.breakdown,
        };
      });

      const myTeam = myTeamId
        ? (entries.find((e) => e.teamId === myTeamId) ?? null)
        : null;
      return {
        updatedAt: new Date().toISOString(),
        entries,
        myTeam,
        phaseId: phase.id,
        phaseSlug,
      };
    },
  };
}