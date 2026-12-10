/**
 * LedgerStore 통합 테스트 — 실제 Docker postgres 사용.
 *
 * 기본 인프라: vitest global-setup이 보장하는 공유 테스트 PG (infra.ts의
 * TEST_DATABASE_URL — 컨테이너 flagstorm-a-pg, 호스트 포트 5433, 마이그레이션
 * 적용 완료). 별도 컨테이너를 수동 기동할 필요가 없도록 기본값을 공유 인프라로
 * 향하게 한다 (과거: 수동 기동 예정이던 flagstorm-b-pg/5434 — 미기동 시 전체
 * 스위트가 조용히 skip되어 원장 통합 커버리지가 사어화되는 문제).
 *
 * 오버라이드: FLAGSTORM_B_PG_URL 환경변수로 별도 DB 지정 가능.
 * DB 미연결 시 테스트는 skip된다 (경고 로그 출력) — 로컬 Docker 없는 환경에서도
 * 순수 단위 테스트는 계속 돌도록.
 *
 * 공유 DB와의 공존: 아래 SCHEMA_DDL은 CREATE TABLE/TYPE IF NOT EXISTS 기반이라
 * 이미 마이그레이션된 공유 스키마에서는 no-op이고, 각 테스트는 매번 새 uuid
 * 픽스처를 만들어 격리된다.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestContext } from 'vitest';
import fc from 'fast-check';
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { ScoringEventType } from '@flagstorm/shared';
import { events, teams, users } from '../../src/db/schema.js';
import { foldScoringEvents, LedgerStore } from '../../src/ledger/store.js';
import type { ScoringEventDraft } from '../../src/ledger/types.js';
import { TEST_DATABASE_URL } from '../infra.js';

const DATABASE_URL = process.env.FLAGSTORM_B_PG_URL ?? TEST_DATABASE_URL;

let db: NodePgDatabase;
let dbReady = false;

/** 스키마(DML)는 서버 기동 시 1회 — 테스트 파일 로컬 DDL과 동등 최소본 */
const SCHEMA_DDL = `
DO $$ BEGIN CREATE TYPE user_role AS ENUM ('player','author','organizer','admin'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE event_status AS ENUM ('draft','published','live','scoring','finished','archived'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE scoring_source AS ENUM ('native','rule','manual','system'); EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  password_hash text NOT NULL,
  display_name text NOT NULL,
  locale text NOT NULL DEFAULT 'ko',
  role user_role NOT NULL DEFAULT 'player',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uid ON users (email);

CREATE TABLE IF NOT EXISTS events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL,
  name text NOT NULL,
  description text,
  status event_status NOT NULL DEFAULT 'draft',
  modes text[] NOT NULL,
  config jsonb NOT NULL,
  scoring_rules jsonb NOT NULL DEFAULT '[]',
  default_locale text NOT NULL DEFAULT 'ko',
  event_domain text,
  starts_at timestamptz,
  ends_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS events_slug_uid ON events (slug);

CREATE TABLE IF NOT EXISTS teams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  join_code text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS teams_event_slug_uid ON teams (event_id, slug);
CREATE UNIQUE INDEX IF NOT EXISTS teams_join_code_uid ON teams (join_code);

CREATE TABLE IF NOT EXISTS scoring_events (
  id serial PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  team_id uuid REFERENCES teams(id) ON DELETE CASCADE,
  type text NOT NULL,
  source scoring_source NOT NULL,
  points_delta integer NOT NULL,
  idempotency_key text NOT NULL,
  subject jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS scoring_events_idem_uid ON scoring_events (idempotency_key);
CREATE INDEX IF NOT EXISTS scoring_events_event_idx ON scoring_events (event_id, id);
CREATE INDEX IF NOT EXISTS scoring_events_team_idx ON scoring_events (team_id);
`;

/** 테스트 격리용 이벤트/팀 픽스처 (매 테스트 새 uuid) */
async function seedEventFixture(): Promise<{
  eventId: string;
  teamId: string;
  userId: string;
}> {
  const userId = randomUUID();
  const eventId = randomUUID();
  const teamId = randomUUID();
  await db.insert(users).values({
    id: userId,
    email: `${userId}@test.flagstorm.local`,
    passwordHash: 'not-a-real-hash',
    displayName: 'Ledger Test User',
  });
  await db.insert(events).values({
    id: eventId,
    slug: `ev-${eventId.slice(0, 8)}`,
    name: 'Ledger Test Event',
    modes: ['jeopardy'],
    config: {},
    createdBy: userId,
  });
  await db.insert(teams).values({
    id: teamId,
    eventId,
    slug: `team-${teamId.slice(0, 8)}`,
    name: 'Ledger Test Team',
    joinCode: randomUUID().slice(0, 8),
    createdBy: userId,
  });
  return { eventId, teamId, userId };
}

function draft(
  eventId: string,
  teamId: string | null,
  type: ScoringEventDraft['type'],
  pointsDelta: number,
  idempotencyKey: string,
): ScoringEventDraft {
  return {
    eventId,
    teamId,
    type,
    source: 'native',
    pointsDelta,
    idempotencyKey,
    subject: { challengeSlug: 'c1', category: 'web', mode: 'jeopardy' },
  };
}

function skipIfDown(ctx: TestContext): void {
  if (!dbReady) ctx.skip();
}

beforeAll(async () => {
  try {
    db = drizzle(DATABASE_URL);
    // probe
    await db.execute(sql`SELECT 1`);
    await db.execute(SCHEMA_DDL);
    dbReady = true;
  } catch (err) {
    console.warn(
      `[ledger integration] postgres 미연결 (${DATABASE_URL}) — 통합 테스트 skip. ` +
        `기본값은 global-setup이 보장하는 공유 테스트 PG(infra.ts TEST_DATABASE_URL)이며 ` +
        `FLAGSTORM_B_PG_URL로 오버라이드할 수 있다.`,
      err instanceof Error ? err.message : err,
    );
    dbReady = false;
  }
});

afterAll(async () => {
  if (dbReady && db?.$client && typeof (db.$client as { end?: () => Promise<void> }).end === 'function') {
    await (db.$client as { end: () => Promise<void> }).end();
  }
});

describe('LedgerStore — append 멱등성', () => {
  it('같은 draft를 두 번 append → 행 1개, 동일 행 반환', async (ctx) => {
    skipIfDown(ctx);
    const { eventId, teamId } = await seedEventFixture();
    const store = new LedgerStore(db);
    const d = draft(eventId, teamId, 'FLAG_SOLVED', 100, `flag:${teamId}:ch-1`);

    const first = await store.append([d]);
    const second = await store.append([d]);

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0]!.id).toBe(first[0]!.id);
    expect(second[0]!.pointsDelta).toBe(100);

    const rows = await store.replay(eventId);
    expect(rows).toHaveLength(1);
  });

  it('배치 내 키 중복 → 행 1개, draft당 행 하나 반환', async (ctx) => {
    skipIfDown(ctx);
    const { eventId, teamId } = await seedEventFixture();
    const store = new LedgerStore(db);
    // 멱등 키는 테이블 전역 UNIQUE — 실행마다 새 eventId를 키에 넣어 격리
    const dupKey = `dup-${eventId}`;
    const d1 = draft(eventId, teamId, 'FLAG_SOLVED', 100, dupKey);
    const d2 = draft(eventId, teamId, 'FIRST_BLOOD', 50, dupKey);

    const rows = await store.append([d1, d2]);
    expect(rows).toHaveLength(2); // draft당 행 하나
    expect(rows[0]!.id).toBe(rows[1]!.id); // 같은 행 참조

    const ledger = await store.replay(eventId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.pointsDelta).toBe(100); // 첫 draft가 기록됨
  });

  it('혼합 배치(신규+충돌 키) → 키별 올바른 행 매핑', async (ctx) => {
    skipIfDown(ctx);
    const { eventId, teamId } = await seedEventFixture();
    const store = new LedgerStore(db);

    const keyA = `mix-a-${eventId}`;
    const keyB = `mix-b-${eventId}`;
    const keyC = `mix-c-${eventId}`;

    const first = await store.append([
      draft(eventId, teamId, 'FLAG_SOLVED', 100, keyA),
      draft(eventId, teamId, 'FIRST_BLOOD', 50, keyB),
    ]);
    expect(first.map((r) => r.idempotencyKey)).toEqual([keyA, keyB]);

    // keyA는 충돌(기존 행 반환), keyC는 신규
    const second = await store.append([
      draft(eventId, teamId, 'FLAG_SOLVED', 999, keyA), // 다른 delta여도 기존 행
      draft(eventId, teamId, 'HINT_COST', -20, keyC),
    ]);
    expect(second.map((r) => r.idempotencyKey)).toEqual([keyA, keyC]);
    expect(second[0]!.id).toBe(first[0]!.id); // 기존 행 재사용
    expect(second[0]!.pointsDelta).toBe(100); // 기존 값 유지 (DO NOTHING)
    expect(second[1]!.pointsDelta).toBe(-20);

    const ledger = await store.replay(eventId);
    expect(ledger).toHaveLength(3);
  });

  it('동시 append(같은 키) → 행 정확히 1개, 양쪽 모두 같은 행 반환', async (ctx) => {
    skipIfDown(ctx);
    const { eventId, teamId } = await seedEventFixture();
    const store = new LedgerStore(db);
    const d = draft(eventId, teamId, 'AD_ATTACK_POINT', 30, `conc-${eventId}`);

    const [r1, r2] = await Promise.all([store.append([d]), store.append([d])]);

    expect(r1[0]!.id).toBe(r2[0]!.id);
    const ledger = await store.replay(eventId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.pointsDelta).toBe(30);
  });
});

describe('LedgerStore — replay/fold/foldAt', () => {
  it('replay는 id 오름차순(기록 순서)으로 반환', async (ctx) => {
    skipIfDown(ctx);
    const { eventId, teamId } = await seedEventFixture();
    const store = new LedgerStore(db);

    await store.append([
      draft(eventId, teamId, 'FLAG_SOLVED', 100, `ro-${eventId}-1`),
      draft(eventId, teamId, 'FIRST_BLOOD', 50, `ro-${eventId}-2`),
      draft(eventId, teamId, 'HINT_COST', -20, `ro-${eventId}-3`),
    ]);

    const rows = await store.replay(eventId);
    expect(rows.map((r) => r.type)).toEqual(['FLAG_SOLVED', 'FIRST_BLOOD', 'HINT_COST']);
    const ids = rows.map((r) => r.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(rows[0]!.id).toBeLessThan(rows[1]!.id);
  });

  it('fold는 버킷 매핑 기대값과 일치', async (ctx) => {
    skipIfDown(ctx);
    const { eventId, teamId } = await seedEventFixture();
    const store = new LedgerStore(db);

    await store.append([
      draft(eventId, teamId, 'FLAG_SOLVED', 100, `fb-${eventId}-1`),
      draft(eventId, teamId, 'FIRST_BLOOD', 50, `fb-${eventId}-2`),
      draft(eventId, teamId, 'HINT_COST', -20, `fb-${eventId}-3`),
      draft(eventId, teamId, 'AD_ATTACK_POINT', 30, `fb-${eventId}-4`),
      draft(eventId, teamId, 'PHASE_BONUS', 200, `fb-${eventId}-5`),
      draft(eventId, teamId, 'DECAY_APPLY', -15, `fb-${eventId}-6`),
    ]);

    const breakdown = await store.fold(eventId);
    expect(breakdown).toEqual({
      jeopardy: 130, // 100 + 50 - 20
      attack: 30,
      defense: 0,
      koth: 0,
      bonus: 200,
      penalty: -15,
      range: 0, // M5 레인지 버킷 (레인지 이벤트 없음)
    });
    // 불변식: 총점 = delta 합
    const total =
      breakdown.jeopardy + breakdown.attack + breakdown.defense +
      breakdown.koth + breakdown.bonus + breakdown.penalty +
      (breakdown.range ?? 0);
    expect(total).toBe(345);
  });

  it('fold(teamId)는 해당 팀 이벤트만 집계 (null 팀 이벤트 제외)', async (ctx) => {
    skipIfDown(ctx);
    const { eventId, teamId, userId } = await seedEventFixture();
    const otherTeamId = randomUUID();
    // 두 번째 팀도 같은 이벤트에 소속 (멀티팀 리더보드 시나리오)
    await db.insert(teams).values({
      id: otherTeamId,
      eventId,
      slug: `team2-${otherTeamId.slice(0, 8)}`,
      name: 'Second Team',
      joinCode: randomUUID().slice(0, 8),
      createdBy: userId,
    });
    const store = new LedgerStore(db);

    await store.append([
      draft(eventId, teamId, 'FLAG_SOLVED', 100, `ft-${eventId}-1`),
      draft(eventId, otherTeamId, 'FLAG_SOLVED', 200, `ft-${eventId}-2`),
      draft(eventId, null, 'PHASE_BONUS', 70, `ft-${eventId}-3`), // 이벤트 수준 (팀 없음)
    ]);

    const all = await store.fold(eventId);
    expect(all.jeopardy).toBe(300); // 100 + 200
    expect(all.bonus).toBe(70);

    const teamA = await store.fold(eventId, teamId);
    expect(teamA.jeopardy).toBe(100);
    expect(teamA.bonus).toBe(0); // null 팀 이벤트는 필터 시 제외

    const teamB = await store.fold(eventId, otherTeamId);
    expect(teamB.jeopardy).toBe(200);
  });

  it('foldAt은 id cutoff까지의 부분 원장만 폴드 (리플레이 재현)', async (ctx) => {
    skipIfDown(ctx);
    const { eventId, teamId } = await seedEventFixture();
    const store = new LedgerStore(db);

    const appended = await store.append([
      draft(eventId, teamId, 'FLAG_SOLVED', 100, `fa-${eventId}-1`),
      draft(eventId, teamId, 'FIRST_BLOOD', 50, `fa-${eventId}-2`),
      draft(eventId, teamId, 'HINT_COST', -20, `fa-${eventId}-3`),
    ]);

    const cutoff = appended[1]!.id; // 첫 두 이벤트(FLAG_SOLVED 100 + FIRST_BLOOD 50)까지
    const partial = await store.foldAt(eventId, cutoff);
    expect(partial).toEqual({
      jeopardy: 150, // 100 + 50
      attack: 0,
      defense: 0,
      koth: 0,
      bonus: 0,
      penalty: 0,
      range: 0, // M5 레인지 버킷 (레인지 이벤트 없음)
    });

    const full = await store.fold(eventId);
    expect(full.jeopardy).toBe(130); // 100 + 50 - 20
    expect(full.penalty).toBe(0); // HINT_COST는 penalty 버킷 아님 (jeopardy)

    // 순수 fold와 동일 결과 (리플레이 일관성)
    const rows = await store.replay(eventId);
    expect(
      foldScoringEvents(
        rows.map((r) => ({ type: r.type as ScoringEventType, pointsDelta: r.pointsDelta })),
      ),
    ).toEqual(full);
  });

  it('foldAt(teamId) 필터 조합', async (ctx) => {
    skipIfDown(ctx);
    const { eventId, teamId } = await seedEventFixture();
    const store = new LedgerStore(db);
    const appended = await store.append([
      draft(eventId, teamId, 'FLAG_SOLVED', 100, `fx-${eventId}-1`),
      draft(eventId, teamId, 'FIRST_BLOOD', 50, `fx-${eventId}-2`),
    ]);
    const partial = await store.foldAt(eventId, appended[0]!.id, teamId);
    expect(partial.jeopardy).toBe(100);
  });
});

describe('LedgerStore — P4 속성: 단일 팀 이벤트는 teamId 필터와 무관', () => {
  it('fold(eventId) === fold(eventId, teamId) when all events same team', async (ctx) => {
    skipIfDown(ctx);
    const store = new LedgerStore(db);

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({ type: fc.constant('FLAG_SOLVED' as const), pointsDelta: fc.nat({ max: 500 }) }),
            fc.record({ type: fc.constant('HINT_COST' as const), pointsDelta: fc.nat({ max: 100 }).map((n) => -n) }),
            fc.record({ type: fc.constant('RULE_EFFECT' as const), pointsDelta: fc.integer({ min: -200, max: 200 }) }),
            fc.record({ type: fc.constant('KOTH_HOLD' as const), pointsDelta: fc.nat({ max: 300 }) }),
            fc.record({ type: fc.constant('DECAY_APPLY' as const), pointsDelta: fc.integer({ min: 1, max: 100 }).map((n) => -n) }),
          ),
          { minLength: 1, maxLength: 15 },
        ),
        async (events) => {
          const { eventId, teamId } = await seedEventFixture();
          const drafts: ScoringEventDraft[] = events.map((e, i) =>
            draft(eventId, teamId, e.type, e.pointsDelta, `p4:${eventId}:${i}`),
          );
          await store.append(drafts);

          const all = await store.fold(eventId);
          const filtered = await store.fold(eventId, teamId);
          expect(filtered).toEqual(all);

          // 총점 불변식도 통합 경로에서 재확인
          const total =
            all.jeopardy + all.attack + all.defense + all.koth + all.bonus + all.penalty;
          expect(total).toBe(drafts.reduce((acc, d) => acc + d.pointsDelta, 0));
        },
      ),
      { numRuns: 15 },
    );
  });
});