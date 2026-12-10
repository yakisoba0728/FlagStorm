/**
 * Vitest globalSetup — Stream A 통합 테스트용 실제 인프라 기동.
 *
 * 1. Docker 컨테이너 보장 (동시 실행에도 안전 — 이미 건강하면 재사용):
 *    - flagstorm-a-pg:    postgres:16-alpine, 호스트 5433
 *    - flagstorm-a-redis: redis:7-alpine,     호스트 6380
 * 2. 준비 대기 (postgres 읽기 가능 / redis PONG).
 * 3. Drizzle 마이그레이션 적용 (멱등 — server/src/db/migrations).
 *
 * teardown에서 컨테이너를 제거한다 (다음 실행은 깨끗한 상태 시작).
 */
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

/** 컨테이너가 존재하는지 (이름 완전 일치) */
async function containerExists(name: string): Promise<boolean> {
  const out = await docker(['ps', '-a', '--filter', `name=^${name}$`, '--format', '{{.Names}}']);
  return out.trim().split('\n').includes(name);
}

/** 컨테이너가 실행 중인지 */
async function containerRunning(name: string): Promise<boolean> {
  const out = await docker(['ps', '--filter', `name=^${name}$`, '--format', '{{.Names}}']);
  return out.trim().split('\n').includes(name);
}

/**
 * 컨테이너 보장 — 존재+실행 중이면 재사용, 정지면 start, 없으면 생성.
 * 동시 테스트 실행에서도 안전 (재사용 우선, 재생성은 최후 수단).
 */
async function ensureContainer(
  name: string,
  runArgs: string[],
): Promise<void> {
  if (await containerExists(name)) {
    if (await containerRunning(name)) return;
    // 존재하지만 정지 — 시작 시도
    await dockerBestEffort(['start', name]);
    if (await containerRunning(name)) return;
  }
  await dockerBestEffort(['rm', '-f', name]);
  await docker(['run', '-d', '--name', name, ...runArgs]);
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

  await waitForPostgres(TEST_DATABASE_URL);
  await waitForRedis(TEST_REDIS_URL);

  // 마이그레이션 적용 (멱등 — 적용 이력은 __drizzle_migrations로 추적)
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  try {
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await pool.end();
  }
}

export async function teardown(): Promise<void> {
  await dockerBestEffort(['rm', '-f', PG_CONTAINER]);
  await dockerBestEffort(['rm', '-f', REDIS_CONTAINER]);
}