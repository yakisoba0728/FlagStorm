import { defineConfig } from 'vitest/config';

/**
 * FlagStorm server 테스트 설정.
 * - 순수 단위 테스트: test/**/*.test.ts (DB 불필요)
 * - 통합 테스트: test/**/*.integration.test.ts (로컬 Docker postgres: flagstorm-b-pg, 호스트 5434)
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // 통합 테스트는 컨테이너 기동 대기 시간을 고려한 여유 타임아웃
    testTimeout: 15_000,
    hookTimeout: 20_000,
  },
});