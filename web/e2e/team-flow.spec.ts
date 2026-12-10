import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

/**
 * FlagStorm M1 갭 픽스 E2E — 팀 생성/참가 UI (FR-CU3) + 문제 상태 필드.
 *
 * 커버 behaviors:
 *  1. 참가자가 UI로 팀 생성 → 조인 코드 발급 + "내 팀" 배지 + 멤버 수
 *  2. UI 생성 문제의 상태 필드 기본값 'published' — 비-작성자에게 노출
 *     (명시적으로 고른 'draft' 문제는 비-작성자에게 미노출)
 *  3. 두 번째 사용자가 조인 코드로 UI Join → 멤버 수 2 + "내 팀" 배지
 *
 * 셀렉터 원칙: role/text 기반 우선 (기존 jeopardy-flow.spec.ts와 동일).
 * 전제: 서버 localhost:3000 / 웹 localhost:5173 이미 기동 (재현 명령은
 * .omc/reviews/m1-e2e-evidence.md 참고).
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 증거 스크린샷 저장 위치: <repo>/.omc/reviews/screenshots */
const SHOTS = path.resolve(HERE, '../../.omc/reviews/screenshots');

/** 실행 단위 고유 접미사 — 같은 DB에 반복 실행해도 slug/email 충돌 없음 */
const RUN = Date.now().toString(36);

const PASSWORD = 'e2e-password-123';
const EVENT_SLUG = `e2e-teams-${RUN}`;
const EVENT_NAME = `E2E Teams ${RUN}`;
const TEAM_NAME = 'E2E Team UI';
const PUBLISHED_TITLE = 'Published via UI';
const DRAFT_TITLE = 'Draft not shown';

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

test('team create/join UI + published challenge visibility', async ({ page, browser }) => {
  // ── 1. 사용자 A 회원가입 (UI) ──
  await registerViaUi(page, 'Teams A', `e2e-teams-a-${RUN}@flagstorm.test`);

  // 시드: 이벤트 생성 + published 전이 (API — 이벤트 생성 UI 커버리지는
  // jeopardy-flow.spec.ts가 담당, 여기서는 팀/문제 UI에 집중)
  const eventRes = await page.request.post('/api/events', {
    data: { slug: EVENT_SLUG, name: EVENT_NAME, modes: ['jeopardy'] },
  });
  expect(eventRes.status()).toBe(201);
  const statusRes = await page.request.patch(`/api/events/${EVENT_SLUG}/status`, {
    data: { status: 'published' },
  });
  expect(statusRes.status()).toBe(200);

  // ── 2. A가 보드에서 UI로 팀 생성 ──
  await page.goto(`/events/${EVENT_SLUG}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(EVENT_NAME);
  const createForm = page.getByRole('form', { name: 'Create team' });
  await expect(createForm).toBeVisible();
  await createForm.getByLabel('Team name').fill(TEAM_NAME);
  await createForm.getByRole('button', { name: 'Create team' }).click();

  // 성공 피드백 + 팀 카드 (조인 코드, 멤버 수, "내 팀" 배지)
  await expect(page.getByRole('status')).toContainText(`Team "${TEAM_NAME}" created`);
  const joinCodeEl = page.getByTestId(/^team-join-code-/).first();
  await expect(joinCodeEl).toBeVisible();
  const joinCode = (await joinCodeEl.textContent())?.trim() ?? '';
  expect(joinCode).toMatch(/^[A-Z0-9]{8}$/);
  await expect(page.getByText('1 members')).toBeVisible();
  await expect(page.getByText('My team')).toBeVisible();
  // 증거 스크린샷 5: 팀 패널 (생성 성공 + 조인 코드)
  await page.screenshot({ path: path.join(SHOTS, '05-team-panel-created.png') });

  // ── 3. A가 UI로 문제 2개 생성 — 기본 published + 명시적 draft ──
  await page.getByRole('link', { name: 'Admin' }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/events/${EVENT_SLUG}$`));
  await page.getByRole('button', { name: /\+ New challenge/ }).click();

  const challengeForm = page.getByRole('form', { name: 'New challenge' });
  await expect(challengeForm).toBeVisible();
  // 갭 픽스 검증: 상태 셀렉트가 존재하고 기본값이 'published'
  await expect(challengeForm.getByLabel('Status', { exact: true })).toHaveValue('published');
  await challengeForm.getByLabel('Title', { exact: true }).fill(PUBLISHED_TITLE);
  await challengeForm.getByLabel('Slug', { exact: true }).fill('published-ui');
  await challengeForm
    .getByLabel('Description')
    .fill('Created through the UI with the default status.');
  await challengeForm.getByLabel('Flag value').fill('FLAG{teams_published}');
  await challengeForm.getByRole('button', { name: 'Create challenge' }).click();
  await expect(challengeForm).toBeHidden();

  // 두 번째 문제 — 상태를 명시적으로 'draft' 선택 (상태 필드 제어 검증)
  await page.getByRole('button', { name: /\+ New challenge/ }).click();
  const draftForm = page.getByRole('form', { name: 'New challenge' });
  await expect(draftForm).toBeVisible();
  await draftForm.getByLabel('Status', { exact: true }).selectOption('draft');
  await draftForm.getByLabel('Title', { exact: true }).fill(DRAFT_TITLE);
  await draftForm.getByLabel('Slug', { exact: true }).fill('draft-hidden');
  await draftForm.getByLabel('Description').fill('Draft challenge not visible to participants.');
  await draftForm.getByLabel('Flag value').fill('FLAG{teams_draft}');
  await draftForm.getByRole('button', { name: 'Create challenge' }).click();
  await expect(draftForm).toBeHidden();

  // ── 4. 사용자 B (비-작성자) — published만 isVisible, draft는 미노출 ──
  const joinerContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173',
  });
  const joinerPage = await joinerContext.newPage();
  const registerRes = await joinerPage.request.post('/api/auth/register', {
    data: {
      email: `e2e-teams-b-${RUN}@flagstorm.test`,
      password: PASSWORD,
      displayName: 'Teams B',
      locale: 'en',
    },
  });
  expect(registerRes.status()).toBe(201);

  await joinerPage.goto(`/events/${EVENT_SLUG}`);
  await expect(joinerPage.getByRole('heading', { level: 1 })).toHaveText(EVENT_NAME);
  // 갭2 검증: UI 생성 문제의 기본 상태 'published'가 참가자에게 노출
  await expect(
    joinerPage.getByRole('button', { name: `Open challenge ${PUBLISHED_TITLE}` }),
  ).toBeVisible();
  // draft 문제는 비-작성자에게 미노출 (서버 상태 필터)
  await expect(
    joinerPage.getByRole('button', { name: `Open challenge ${DRAFT_TITLE}` }),
  ).toHaveCount(0);

  // ── 5. B가 조인 코드로 UI Join (소문자 입력 — 서버 정규화 검증) ──
  const joinForm = joinerPage.getByRole('form', { name: 'Join team' });
  await expect(joinForm).toBeVisible();
  await joinForm.getByLabel('Join code').fill(joinCode.toLowerCase());
  await joinForm.getByRole('button', { name: 'Join' }).click();
  await expect(joinerPage.getByRole('status')).toContainText(
    `Joined team "${TEAM_NAME}"`,
  );
  // 멤버 수 2 (생성자 captain + B member) + B 뷰에 "내 팀" 배지
  await expect(joinerPage.getByText('2 members')).toBeVisible();
  await expect(joinerPage.getByText('My team')).toBeVisible();
  // 증거 스크린샷 6: 조인 후 B의 팀 패널
  await joinerPage.screenshot({
    path: path.join(SHOTS, '06-team-joined-second-user.png'),
  });
  await joinerContext.close();
});