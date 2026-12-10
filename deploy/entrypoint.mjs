/**
 * 기동 시 DB 마이그레이션 (deploy/entrypoint.sh가 호출).
 *
 * 프로덕션 의존성만 사용 — drizzle-orm(node-postgres) + pg. drizzle-kit은
 * devDependency라 런타임 이미지(--omit=dev)에 없으므로 마이그레이션 SQL은
 * drizzle-orm의 migrator로 직접 적용한다 (서버 이미지에 server/src/db/migrations 포함).
 *
 * 동시성: 스케일아웃(레플리카 N개) 시 모든 레플리카가 동시에 migrate를 실행할
 * 수 있다. pg 어드바이저리 락으로 직렬화 — 첫 레플리카가 마이그레이션 중에도
 * 다른 레플리카의 헬스체크가 실패하지 않는다 (migrate는 멱등).
 */
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('[migrate] DATABASE_URL이 설정되지 않았다');
  process.exit(1);
}

// 임의 상수 락 키 — FlagStorm 마이그레이션 직렬화용
const LOCK_KEY = 8675309;

const pool = new pg.Pool({ connectionString: url, max: 5 });
try {
  await pool.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  try {
    await migrate(drizzle(pool), {
      migrationsFolder: '/app/server/src/db/migrations',
    });
    console.log('[migrate] migrations applied');
  } finally {
    await pool.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
  }
} finally {
  await pool.end();
}