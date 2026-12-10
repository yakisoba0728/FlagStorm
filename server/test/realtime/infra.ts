/**
 * Stream C 실시간 테스트 인프라 헬퍼.
 *
 * 통합 테스트는 실제 Docker 인프라를 사용한다:
 * - Redis:   컨테이너 `flagstorm-c-redis` (redis:7-alpine, 호스트 포트 6382)
 *            docker run -d --name flagstorm-c-redis -p 6382:6379 redis:7-alpine
 * - Postgres: 컨테이너 `flagstorm-c-pg` (postgres:16-alpine, 호스트 포트 5435)
 *            docker run -d --name flagstorm-c-pg -p 5435:5432 \
 *              -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=flagstorm_c_test postgres:16-alpine
 *
 * 환경 변수로 오버라이드: FLAGSTORM_C_REDIS_URL, FLAGSTORM_C_PG_URL.
 * 인프라가 없으면 해당 스위트는 skip된다 (단위 테스트는 항상 실행).
 */
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { Redis } from 'ioredis';

export const REDIS_URL = process.env.FLAGSTORM_C_REDIS_URL ?? 'redis://127.0.0.1:6382';
export const PG_URL =
  process.env.FLAGSTORM_C_PG_URL ?? 'postgres://postgres:postgres@127.0.0.1:5435/flagstorm_c_test';

/** 테스트마다 고유한 이벤트/스트림 슬러그 (테스트 간 오염 방지) */
export function uniqueSlug(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

export function makeTestRedis(url = REDIS_URL): Redis {
  return new Redis(url, {
    lazyConnect: true,
    connectTimeout: 2000,
    maxRetriesPerRequest: 2,
    retryStrategy: () => null,
  });
}

export async function isRedisUp(): Promise<boolean> {
  const r = makeTestRedis();
  try {
    await r.connect();
    return (await r.ping()) === 'PONG';
  } catch {
    return false;
  } finally {
    r.disconnect();
  }
}

export async function isPgUp(): Promise<boolean> {
  const pool = new Pool({
    connectionString: PG_URL,
    connectionTimeoutMillis: 2000,
    max: 1,
  });
  try {
    const c = await pool.connect();
    c.release();
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/**
 * 실시간 테스트용 최소 스키마 — server/src/db/schema.ts의
 * users/events/teams/challenges/scoring_events/score_snapshots를
 * raw CREATE TABLE로 미러링 (drizzle DML과 호환되면 충분).
 */
export const TEST_DDL = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  display_name text NOT NULL,
  locale text NOT NULL DEFAULT 'ko',
  role text NOT NULL DEFAULT 'player',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  description text,
  status text NOT NULL DEFAULT 'draft',
  modes text[] NOT NULL DEFAULT '{}',
  config jsonb NOT NULL DEFAULT '{}',
  scoring_rules jsonb NOT NULL DEFAULT '[]',
  default_locale text NOT NULL DEFAULT 'ko',
  event_domain text,
  starts_at timestamptz,
  ends_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS teams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  join_code text NOT NULL UNIQUE,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, slug)
);
CREATE TABLE IF NOT EXISTS challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  slug text NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  category text NOT NULL,
  points integer NOT NULL DEFAULT 100,
  status text NOT NULL DEFAULT 'draft',
  sort_order integer NOT NULL DEFAULT 0,
  config jsonb NOT NULL DEFAULT '{}',
  bundle jsonb,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, slug)
);
CREATE TABLE IF NOT EXISTS scoring_events (
  id serial PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  team_id uuid REFERENCES teams(id) ON DELETE CASCADE,
  type text NOT NULL,
  source text NOT NULL,
  points_delta integer NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  subject jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS score_snapshots (
  event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  total integer NOT NULL DEFAULT 0,
  breakdown jsonb NOT NULL DEFAULT '{}',
  rank integer,
  taken_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, team_id)
);
`;

export async function setupTestDatabase(): Promise<Pool> {
  const pool = new Pool({
    connectionString: PG_URL,
    max: 5,
    connectionTimeoutMillis: 3000,
  });
  const client = await pool.connect();
  try {
    await client.query(TEST_DDL);
  } finally {
    client.release();
  }
  return pool;
}

export async function resetTestDatabase(pool: Pool): Promise<void> {
  await pool.query(
    'TRUNCATE score_snapshots, scoring_events, challenges, teams, events, users CASCADE',
  );
}

/** 테스트 이벤트의 Redis 키 정리 (lb/feed/seq) */
export async function cleanupEventRedis(redis: Redis, eventId: string, eventSlug: string): Promise<void> {
  const keys = [
    `lb:${eventId}:scores`,
    `lb:${eventId}:applied`,
    `feed:${eventSlug}`,
    `seq:${eventSlug}:feed`,
  ];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', `lb:${eventId}:bd:*`, 'COUNT', 200);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');
  if (keys.length > 0) await redis.del(...keys);
}

/** 조건 만족까지 폴링 (단순 대기 헬퍼) */
export async function waitFor<T>(
  get: () => T | undefined | null | Promise<T | undefined | null>,
  pred: (v: T) => boolean,
  timeoutMs = 3000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined | null;
  while (Date.now() < deadline) {
    last = await get();
    if (last !== undefined && last !== null && pred(last)) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor: condition not met within ${timeoutMs}ms (last=${JSON.stringify(last)})`);
}