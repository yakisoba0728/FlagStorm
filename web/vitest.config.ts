import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // 계약 테스트가 실제 서버 소스/테스트 더블을 참조하기 위한 별칭
      '@server-src': fileURLToPath(new URL('../server/src', import.meta.url)),
      '@server-test': fileURLToPath(new URL('../server/test', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    css: false,
    // 계약 테스트(contract.test.ts)가 실제 buildApp + Docker Postgres/Redis를
    // 사용 — Stream A의 테스트 인프라 부트스트랩을 재사용한다 (멱등: 컨테이너
    // 존재+건강하면 재사용, 마이그레이션 해시 동일하면 생략).
    globalSetup: ['../server/test/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 180_000,
  },
});