/**
 * Drizzle Kit 설정 — PostgreSQL 방언 (ADR-003).
 * 마이그레이션 산출물: server/src/db/migrations/ (docs/03-data-model.md §4).
 */
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './src/db/migrations',
  dbCredentials: {
    url:
      process.env.DATABASE_URL ??
      'postgres://flagstorm:flagstorm@localhost:5433/flagstorm',
  },
  verbose: true,
  strict: true,
});