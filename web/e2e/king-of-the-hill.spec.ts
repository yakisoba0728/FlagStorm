import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

/**
 * FlagStorm M3 (King of the Hill) 브라우저 E2E — 헌장 §5 게이트 증거.
 *
 * 커버 behaviors:
 *  1. 회원가입 → 이벤트 생성 (KoTH 모드, UI 모달)
 *  2. 대회 보드 → KoTH 모드 내비게이션 링크 (고아 라우트 수정 증거 — 리뷰 M2/M14)
 *  3. 언덕 캡처 (UI — flag_submit 조건: 플래그 입력 → 'Capture hill')
 *  4. 캡처 성공 피드백 + 캡처 토큰 발급 표시 (FR-K3/K7)
 *  5. 소유권 이전 (언덕 카드 owner = 캡처 팀) + 캡처 횟수 (FR-K1)
 *  6. 홀딩 점수 시간 기반 누적 (서버 60초 틱 — 리더보드 API 폴링, FR-K2)
 *
 * 전제 (jeopardy-flow.spec.ts와 동일): 서버 :3000, 웹 :5173 (vite dev).
 * 증거 스크린샷은 .omc/reviews/screenshots에 저장한다.
 *
 * 셀렉터 원칙: role/label/text 기반 우선, data-testid는 보조.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(HERE, '../../.omc/reviews/screenshots');

/** 실행 단위 고유 접미사 — 같은 DB에 반복 실행해도 slug/email 충돌 없음 */
const RUN = Date.now().toString(36);

const PASSWORD = 'e2e-password-123';
const EVENT_NAME = `E2E King of the Hill ${RUN}`;
const EVENT_SLUG = `e2e-king-of-the-hill-${RUN}`;
const HILL_NAME = 'Summit Hill';
const TEAM_NAME = 'E2E Hill Team';
const HILL_FLAG = 'FLAG{e2e_koth_hill}';

/** 회원가입 (UI) — 로케일 English 고정 (어션 문구를 en 리소스로 단정) */
async function registerViaUi(
  page: Page,
  displayName: string,
  email: string,
): Promise<void> {
  await page.goto('/register');
  await page.getByLabel('Display name').fill(displayName);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.locator('#register-locale').selectOption('en');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('.auth-state')).toContainText(displayName);
}

/**
 * KoTH 콘텐츠 시드 — 문제(flag_submit 조건용) + 언덕 + 팀 생성 후 live 전이.
 * 이벤트는 이미 존재해야 한다 (테스트 1: UI 생성, 테스트 2: API 생성).
 * 언덕: flag_submit 조건 + 캡처 토큰 활성화 (FR-K3/K7 UI 커버).
 */
async function seedKothContent(
  page: Page,
  slug: string,
): Promise<{ hillId: string; challengeId: string }> {
  const challengeRes = await page.request.post(`/api/events/${slug}/challenges`, {
    data: {
      slug: 'koth-flag',
      title: 'Koth Flag',
      description: 'Flag for the hill capture condition.',
      category: 'misc',
      points: 100,
      status: 'published',
      config: { flag: { type: 'static', value: HILL_FLAG } },
    },
  });
  expect(challengeRes.status()).toBe(201);
  const challenge = await challengeRes.json();

  const hillRes = await page.request.post(`/api/events/${slug}/hills`, {
    data: {
      name: HILL_NAME,
      description: 'The main hill',
      captureCondition: { type: 'flag_submit', challengeId: challenge.id },
      holdRatePerSec: 1,
      config: { tokenEnabled: true, ttlSec: 300, bonus: 50 },
    },
  });
  expect(hillRes.status()).toBe(201);
  const hill = await hillRes.json();

  const teamRes = await page.request.post(`/api/events/${slug}/teams`, {
    data: { name: TEAM_NAME },
  });
  expect(teamRes.status()).toBe(201);

  // 제출 게이트 + 워커 시동: draft → published → live
  for (const status of ['published', 'live']) {
    const res = await page.request.patch(`/api/events/${slug}/status`, {
      data: { status },
    });
    expect(res.status()).toBe(200);
  }

  return { hillId: hill.id, challengeId: challenge.id };
}

test('KoTH flow: event → hill capture (UI) → ownership + token', async ({
  page,
}) => {
  const email = `e2e-koth-main-${RUN}@flagstorm.test`;

  // ── 1. 회원가입 (UI) ──
  await registerViaUi(page, 'E2E KOTH Player', email);

  // ── 2. 이벤트 생성 (UI 모달 — KoTH 모드만 선택) ──
  await page.getByRole('button', { name: /\+ Create event/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Event name').fill(EVENT_NAME);
  await expect(dialog.getByLabel('Slug')).toHaveValue(EVENT_SLUG);
  // 기본 체크 Jeopardy 해제 → King of the Hill만 선택
  await dialog.getByLabel('Jeopardy').uncheck();
  await dialog.getByLabel('King of the Hill').check();
  await dialog.getByRole('button', { name: 'Create event' }).click();

  // 생성 후 이벤트 보드로 이동
  await expect(page).toHaveURL(new RegExp(`/events/${EVENT_SLUG}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(EVENT_NAME);

  // ── 3. API 시드 (언덕/문제/팀 — UI에 언덕 생성 화면이 없음, 증거 문서에 갭 기록) ──
  const { hillId } = await seedKothContent(page, EVENT_SLUG);

  // ── 4. 모드 내비게이션 링크 (고아 라우트 수정) → KoTH 페이지 진입 ──
  const kothLink = page.getByRole('link', { name: 'King of the Hill' });
  await expect(kothLink).toBeVisible();
  await kothLink.click();
  await expect(page).toHaveURL(
    new RegExp(`/events/${EVENT_SLUG}/king-of-the-hill$`),
  );
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'King of the Hill',
  );
  // 상태 반사: 이벤트 Live 배지 (리뷰 MEDIUM #3)
  await expect(page.locator('span.badge', { hasText: 'Live' })).toBeVisible();

  // ── 5. 언덕 카드 initialState 확인 (미점령) ──
  const card = page.locator(`[data-testid="koth-hill-${hillId}"]`);
  await expect(card).toBeVisible();
  await expect(card).toContainText(HILL_NAME);
  // 캡처 조건 칩 (flag_submit)
  await expect(card.getByText('Flag submit')).toBeVisible();
  // 소유권: 미점령
  await expect(card.getByTestId('koth-hill-owner')).toHaveText('Unclaimed');

  // ── 6. 캡처 (UI — 플래그 입력 → Capture hill) ──
  await card.getByLabel('Capture flag').fill(HILL_FLAG);
  await card.getByRole('button', { name: 'Capture hill' }).click();

  // 캡처 성공 피드백 (aria-live=status — KingOfTheHillCaptureStatus)
  const status = page.getByTestId('koth-capture-status');
  await expect(status).toContainText('Captured! (flag_submitted_correct)');
  // 캡처 토큰 발급 표시 (FR-K3/K7 — tokenEnabled 언덕)
  await expect(status).toContainText(/Capture token issued/);

  // ── 7. 소유권 이전 + 캡처 횟수 (캡처 직후 즉시 refetch) ──
  await expect(card.getByTestId('koth-hill-owner')).toHaveText(TEAM_NAME);
  await expect(card.getByTestId('koth-hill-captured')).toHaveText('1');
  // 홀딩 타이머 표시 (홀딩 시간 라이브 갱신 — FR-K2)
  await expect(card.getByTestId('koth-hill-timer')).toBeVisible();
  // 증거 스크린샷 1: 캡처 성공 + 소유권 이전
  await page.screenshot({
    path: path.join(SHOTS, '08-koth-hill-captured.png'),
  });
});

test('KoTH 홀딩 점수: 시간 기반 누적 (60초 틱 — FR-K2)', async ({ page }) => {
  // 시간 기반 채점은 워커 틱(60초) 대기 필요 — 기본 120초보다 긴 허용 시간
  test.setTimeout(240_000);

  const slug = `e2e-koth-hold-${RUN}`;
  await registerViaUi(page, 'E2E KOTH Hold', `e2e-koth-hold-${RUN}@flagstorm.test`);

  // 이벤트 생성 (API — UI 이벤트 생성은 첫 테스트에서 커버)
  const eventRes = await page.request.post('/api/events', {
    data: { slug, name: 'E2E KOTH Hold Event', modes: ['koth'] },
  });
  expect(eventRes.status()).toBe(201);

  const { hillId } = await seedKothContent(page, slug);

  // 캡처 (API — UI 경로는 첫 테스트에서 커버)
  const captureRes = await page.request.post(
    `/api/events/${slug}/hills/${hillId}/capture`,
    { data: { flag: HILL_FLAG } },
  );
  expect(captureRes.status()).toBe(200);
  const capture = await captureRes.json();
  expect(capture.captured).toBe(true);
  expect(capture.state.ownerTeamId).not.toBeNull();

  // 홀딩 점수 누적 대기 — 서버 60초 틱이 홀딩 점수(KOTH_HOLD)를 원장에
  // append하고 리더보드에 반영한다. 폴링으로 시간 기반 채점을 검증.
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/events/${slug}/leaderboard`);
        if (res.status() !== 200) return 0;
        const body = await res.json();
        const entries = (body.entries ?? []) as Array<{
          teamName: string;
          breakdown: { koth?: number };
        }>;
        const entry = entries.find((e) => e.teamName === TEAM_NAME);
        return entry?.breakdown?.koth ?? 0;
      },
      { timeout: 120_000, intervals: [5_000, 10_000, 15_000] },
    )
    .toBeGreaterThan(0);

  // 증거 스크린샷 2: 홀딩 점수 반영된 리더보드 (UI — KoTH 분해 컬럼 확인)
  await page.goto(`/events/${slug}/king-of-the-hill`);
  const teamRow = page.getByRole('row', { name: new RegExp(TEAM_NAME) });
  await expect(teamRow).toBeVisible();
  await expect(
    page.getByRole('columnheader', { name: 'KoTH' }),
  ).toBeVisible();
  await page.screenshot({
    path: path.join(SHOTS, '09-koth-hold-points-leaderboard.png'),
  });
});