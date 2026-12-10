/**
 * Stream A 테스트 인프라 — Docker 기반 실제 PostgreSQL/Redis.
 *
 * 컨테이너 (리드 브리프 지정):
 * - postgres:16-alpine → flagstorm-a-pg, 호스트 포트 5433
 * - redis:7-alpine     → flagstorm-a-redis, 호스트 포트 6380
 *
 * 기동/정리는 test/global-setup.ts가 담당한다.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import { Redis } from 'ioredis';

const execFileAsync = promisify(execFile);

export const PG_CONTAINER = 'flagstorm-a-pg';
export const REDIS_CONTAINER = 'flagstorm-a-redis';
export const PG_PORT = 5433;
export const REDIS_PORT = 6380;
export const PG_USER = 'flagstorm';
export const PG_PASSWORD = 'flagstorm';
export const PG_DATABASE = 'flagstorm';

export const TEST_DATABASE_URL = `postgres://${PG_USER}:${PG_PASSWORD}@localhost:${PG_PORT}/${PG_DATABASE}`;
export const TEST_REDIS_URL = `redis://localhost:${REDIS_PORT}`;

export async function docker(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('docker', args, {
    timeout: 180_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

/** 실패를 무시하는 docker 명령 (rm -f 등 멱등 정리용) */
export async function dockerBestEffort(args: string[]): Promise<void> {
  try {
    await docker(args);
  } catch {
    // 이미 없음 등 — 무시
  }
}

/** 조건 만족까지 폴링 */
export async function waitFor<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  intervalMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`waitFor: timed out after ${timeoutMs}ms`);
}

export async function waitForPostgres(
  url: string,
  timeoutMs = 90_000,
): Promise<void> {
  await waitFor(async () => {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
    try {
      await client.connect();
      await client.query('SELECT 1');
    } finally {
      await client.end().catch(() => undefined);
    }
  }, timeoutMs);
}

export async function waitForRedis(url: string, timeoutMs = 30_000): Promise<void> {
  await waitFor(async () => {
    // 시도마다 새 probe — 재연결 상태 머신 복잡함을 피한다
    const probe = new Redis(url, {
      lazyConnect: true,
      connectTimeout: 2000,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });
    try {
      await probe.connect();
      await probe.ping();
    } finally {
      probe.disconnect();
    }
  }, timeoutMs);
}