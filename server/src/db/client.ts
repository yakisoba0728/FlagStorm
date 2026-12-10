/**
 * PostgreSQL 연결 — node-postgres Pool 위 Drizzle 인스턴스 (ADR-003).
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type Db = ReturnType<typeof createDb>;

/**
 * 데이터베이스 URL로 Drizzle 인스턴스를 생성한다.
 * 풀은 인스턴스에 바인딩되므로 앱 종료 시 `db.$client.end()`로 정리한다.
 *
 * 복원력 (H-1): node-postgres Pool은 리스너 없는 'error' 이벤트(idle 클라이언트
 * 오류, PG 재시작, 네트워크 블립)에서 uncaught throw → 프로세스 크래시한다.
 * 스케일아웃 레플리카 전원이 동시 크래시되는 것을 막기 위해 항상 'error'
 * 리스너를 등록한다. onError 미지정 시 console.error로 폴백 (테스트/dev 가시성).
 *
 * @param poolMax PostgreSQL 풀 최대 커넥션 수 (DB_POOL_MAX — 기본 10)
 * @param onError 풀 오류 보고 콜백 (구조화 로거 바인딩 — 미지정 시 console.error)
 */
export function createDb(
  databaseUrl: string,
  poolMax = 10,
  onError?: (err: Error) => void,
) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: poolMax });
  pool.on('error', (err: Error) => {
    if (onError) onError(err);
    else console.error('[db] pool error:', err.message);
  });
  return drizzle(pool, { schema });
}