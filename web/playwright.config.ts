import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright E2E 설정 — FlagStorm M1 게이트 증거 수집용.
 *
 * 전제 (재현 명령은 .omc/reviews/m1-e2e-evidence.md 참고):
 * - 서버: http://localhost:3000 (빌드된 dist, Pg 5437 / Redis 6384)
 * - 웹:   http://localhost:5173 (vite dev, /api·/ws → 3000 프록시)
 *
 * webServer는 의도적으로 미사용 — 서버/웹 프로세스는 테스트 밖에서
 * 관리하며, 증거 스크린샷은 .omc/reviews/screenshots에 저장한다.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  // 직렬 실행 — 시드 데이터(이벤트/팀)가 같은 DB를 공유하므로 순서 보장이 안전
  workers: 1,
  retries: 0,
  // E2E는 실제 서버/DB 왕복 포함 — 기본 30s는 조인 플로우처럼 단계가 많은
  // 시나리오에서 부족 (관측: 33.6s 소요 후 타임아웃)
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: '../.omc/reviews/e2e-report', open: 'never' }],
  ],
  outputDir: '../.omc/reviews/e2e-artifacts',
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173',
    viewport: { width: 1280, height: 900 },
    // 실패 시에만 자동 스크린샷/트레이스 — 명시적 증거 스크린샷과 분리
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});