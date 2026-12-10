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
 */
export function createDb(databaseUrl: string) {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  return drizzle(pool, { schema });
}