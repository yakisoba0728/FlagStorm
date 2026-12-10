import { defineConfig } from 'vitest/config';

/**
 * 순수 단위 테스트용 최소 설정 (Docker/DB 인프라 불필요).
 * Stream A의 vitest.config.ts(globalSetup: 실제 PG/Redis 기동)는 통합 테스트용이며,
 * 프로바이더/워커 단위 테스트는 이 설정으로 분리 실행할 수 있다:
 *   npx vitest run --config vitest.unit.config.ts
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'test/providers/**/*.test.ts',
      'test/workers/**/*.test.ts',
      'src/**/*.test.ts',
    ],
    testTimeout: 15_000,
    hookTimeout: 20_000,
  },
});