import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // 통합 테스트는 하나의 Docker Postgres/Redis를 공유한다 — 파일 간
    // 공유 상태(유니크 슬러그/이메일/조인 코드) 경합을 피려고 직렬 실행.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 180_000,
  },
});