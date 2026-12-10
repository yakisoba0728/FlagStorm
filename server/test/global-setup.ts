/**
 * Vitest globalSetup — Stream A 통합 테스트용 실제 인프라 부트스트랩.
 *
 * 1. Docker 컨테이너 보장 (동시 실행에도 안전 — 존재+건강하면 재사용):
 *    - flagstorm-a-pg:    postgres:16-alpine, 호스트 5433
 *    - flagstorm-a-redis: redis:7-alpine,     호스트 6380
 * 2. 환경변수 TEST_DATABASE_URL / TEST_REDIS_URL 주입 (다른 스트림 테스트 참고용).
 * 3. 준비 대기 (postgres 읽기 가능 / redis PONG).
 * 4. Drizzle 마이그레이션 적용 — 현재 마이그레이션 해시가 이미 기록돼 있으면
 *    리셋/재적용 생략 (동시 실행 프로세스 간 스키마 공유), 아니면 public+drizzle
 *    스키마 전체 리셋 후 재적용 (advisory lock으로 직렬화).
 *
 * teardown: 컨테이너를 제거하지 않는다 (재사용 전제 — 동시 실행 시 다른
 * 프로세스의 테스트가 실행 중 컨테이너가 삭제되는 ECONNREFUSED 경합 방지).
 * 깨끗한 시작이 필요하면 `docker rm -f flagstorm-a-pg flagstorm-a-redis`.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import {
  docker,
  dockerBestEffort,
  waitForPostgres,
  waitForRedis,
  PG_CONTAINER,
  REDIS_CONTAINER,
  PG_PORT,
  REDIS_PORT,
  PG_USER,
  PG_PASSWORD,
  PG_DATABASE,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
} from './infra.js';

const MIGRATIONS_FOLDER = fileURLToPath(
  new URL('../src/db/migrations', import.meta.url),
);

/** 마이그레이션 직렬화용 advisory lock 키 (임의 상수) */
const MIGRATION_LOCK_KEY = 7483921;

/**
 * 현재 마이그레이션 파일들의 sha256 — drizzle migrator의 해시 계산과 동일
 * (파일 전체 내용 기준, drizzle-orm/migrator.js 참조).
 */
function currentMigrationHashes(folder: string): string[] {
  const journal = JSON.parse(
    readFileSync(join(folder, 'meta', '_journal.json'), 'utf8'),
  ) as { entries: Array<{ tag: string }> };
  return journal.entries.map((entry) =>
    createHash('sha256')
      .update(readFileSync(join(folder, `${entry.tag}.sql`), 'utf8'))
      .digest('hex'),
  );
}

/**
 * 스키마가 현재 마이그레이션 기준으로 최신 상태인지 확인.
 *
 * 두 가지를 모두 검사한다:
 * 1. 모든 현재 마이그레이션 해시가 기록 테이블에 있는가
 * 2. 도메인 테이블이 실제로 존재하는가 — drizzle의 적용 판정은 시각 기반이므로
 *    (기록만 남아 있고 테이블이 사라진 부분 드롭 상태에서 migrate가 조용히
 *    건너뛰는 문제) 기록만으로 참이라고 판단하면 안전하지 않다.
 *
 * 참이면 리셋/재적용을 생략한다 — 동시 실행 시 두 프로세스가 같은 스키마를
 * 공유하게 된다 (드롭 경합 방지).
 */
async function schemaIsCurrent(client: pg.PoolClient): Promise<boolean> {
  const hashes = currentMigrationHashes(MIGRATIONS_FOLDER);
  if (hashes.length === 0) return false;
  try {
    // 기록 테이블 위치는 스키마별 default에 따라 다를 수 있어 검색한다
    const loc = await client.query(
      "SELECT schemaname FROM pg_tables WHERE tablename = '__drizzle_migrations' LIMIT 1",
    );
    if (loc.rowCount === 0) return false;
    const { schemaname } = loc.rows[0] as { schemaname: string };
    const res = await client.query(
      `SELECT hash FROM "${schemaname}"."__drizzle_migrations"`,
    );
    const stored = new Set(
      (res.rows as Array<{ hash: string }>).map((r) => r.hash),
    );
    if (!hashes.every((h) => stored.has(h))) return false;

    // 핵심 테이블 실존 확인 (부분 드롭으로 기록만 남은 상태 감지)
    const tables = await client.query(
      `SELECT COUNT(*)::int AS n FROM pg_tables
        WHERE schemaname = 'public' AND tablename IN
        ('users','events','teams','challenges','submissions','scoring_events','score_snapshots')`,
    );
    return (tables.rows[0] as { n: number }).n === 7;
  } catch {
    // 테이블 없음/쿼리 실패 → 마이그레이션 필요로 간주
    return false;
  }
}

/** 컨테이너가 존재하는지 (이름 완전 일치) */
async function containerExists(name: string): Promise<boolean> {
  const out = await docker([
    'ps',
    '-a',
    '--filter',
    `name=^${name}$`,
    '--format',
    '{{.Names}}',
  ]);
  return out.trim().split('\n').includes(name);
}

/** 컨테이너가 실행 중인지 */
async function containerRunning(name: string): Promise<boolean> {
  const out = await docker([
    'ps',
    '--filter',
    `name=^${name}$`,
    '--format',
    '{{.Names}}',
  ]);
  return out.trim().split('\n').includes(name);
}

/**
 * 컨테이너 보장 — 존재+실행 중이면 재사용, 정지면 start, 없으면 생성.
 * 동시 실행 경합(두 프로세스가 동시에 생성)은 이름 충돌 재시도로 흡수한다.
 */
async function ensureContainer(name: string, runArgs: string[]): Promise<void> {
  if (await containerExists(name)) {
    if (await containerRunning(name)) return;
    // 존재하지만 정지 — 시작 시도
    await dockerBestEffort(['start', name]);
    if (await containerRunning(name)) return;
  }
  await dockerBestEffort(['rm', '-f', name]);
  try {
    await docker(['run', '-d', '--name', name, ...runArgs]);
  } catch (err) {
    // 동시 실행: 다른 프로세스가 같은 이름으로 먼저 생성했을 수 있음
    if (await containerExists(name)) return;
    throw err;
  }
}

export async function setup(): Promise<void> {
  await ensureContainer(PG_CONTAINER, [
    '-e',
    `POSTGRES_USER=${PG_USER}`,
    '-e',
    `POSTGRES_PASSWORD=${PG_PASSWORD}`,
    '-e',
    `POSTGRES_DB=${PG_DATABASE}`,
    '-p',
    `${PG_PORT}:5432`,
    'postgres:16-alpine',
  ]);

  await ensureContainer(REDIS_CONTAINER, [
    '-p',
    `${REDIS_PORT}:6379`,
    'redis:7-alpine',
  ]);

  // 다른 스트림 테스트가 참조할 수 있는 환경변수 주입
  process.env.TEST_DATABASE_URL = TEST_DATABASE_URL;
  process.env.TEST_REDIS_URL = TEST_REDIS_URL;

  await waitForPostgres(TEST_DATABASE_URL);
  await waitForRedis(TEST_REDIS_URL);

  // 마이그레이션 적용 — advisory lock으로 동시 실행 시 직렬화
  // (동시 CREATE TYPE 중복 23505 경합 방지). 현재 마이그레이션이 이미
  // 적용돼 있으면 리셋을 생략해 동시 실행 프로세스가 같은 스키마를 공유한다.
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  try {
    const client = await pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      if (!(await schemaIsCurrent(client))) {
        // 전체 리셋 — 도메인 테이블(public)과 기록 테이블(drizzle 스키마)을
        // 함께 드롭해야 다음 migrate가 깨끗이 재적용한다.
        await client.query('DROP SCHEMA IF EXISTS public CASCADE');
        await client.query('DROP SCHEMA IF EXISTS drizzle CASCADE');
        await client.query('CREATE SCHEMA public');
        const db = drizzle(pool);
        await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      }
    } finally {
      await client
        .query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY])
        .catch(() => undefined);
      client.release();
    }
  } finally {
    await pool.end();
  }
}

export async function teardown(): Promise<void> {
  // 의도적으로 컨테이너를 제거하지 않는다 (재사용 전제 — 헤더 주석 참조).
}