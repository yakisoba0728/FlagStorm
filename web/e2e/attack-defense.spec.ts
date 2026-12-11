import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { promoteToOrganizer, registerViaUi } from './helpers';

/**
 * FlagStorm M2 (Attack & Defense) 브라우저 E2E — 헌장 §5 게이트 증거.
 *
 * 커버 behaviors:
 *  1. 회원가입 → 이벤트 생성 (A&D 모드, UI 모달)
 *  2. 대회 보드 → A&D 모드 내비게이션 링크 (고아 라우트 수정 증거 — 리뷰 M2/M14)
 *  3. 서비스 생성 (UI 폼 — ad.createSubmit 문자열 라벨 회귀 포함)
 *  4. 공격 제출 (UI — 대상 선택 + 근거) → 채점 성공 피드백 (자사 서비스
 *     half_points 정책: 기본 100점 → +50점)
 *  5. 리더보드에 공격 점수 반영 (UI)
 *  6. 이벤트 상태 반사: finished 상태에서 액션 비활성 (리뷰 MEDIUM #3)
 *
 * 전제 (jeopardy-flow.spec.ts와 동일): 서버 :3000 (빌드 dist, Pg 5437 /
 * Redis 6384), 웹 :5173 (vite dev). 증거 스크린샷은
 * .omc/reviews/screenshots에 저장한다.
 *
 * 셀렉터 원칙: role/label/text 기반 우선, data-testid는 보조.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(HERE, '../../.omc/reviews/screenshots');

/** 실행 단위 고유 접미사 — 같은 DB에 반복 실행해도 slug/email 충돌 없음 */
const RUN = Date.now().toString(36);

const PASSWORD = 'e2e-password-123';
const EVENT_NAME = `E2E Attack Defense ${RUN}`;
const EVENT_SLUG = `e2e-attack-defense-${RUN}`;
const SERVICE_NAME = 'E2E Web Service';
const TEAM_NAME = 'E2E Alpha';
const ATTACK_EVIDENCE = 'FLAG{e2e_attack_evidence}';

/** 이벤트 상태를 published → live로 전이 (워커 시동: onEventWentLive) */
async function goLive(page: Page, slug: string): Promise<void> {
  const pub = await page.request.patch(`/api/events/${slug}/status`, {
    data: { status: 'published' },
  });
  expect(pub.status()).toBe(200);
  const live = await page.request.patch(`/api/events/${slug}/status`, {
    data: { status: 'live' },
  });
  expect(live.status()).toBe(200);
  expect((await live.json()).status).toBe('live');
}

test('A&D flow: event → service create → attack submit → leaderboard', async ({
  page,
}) => {
  const email = `e2e-ad-main-${RUN}@flagstorm.test`;

  // ── 1. 회원가입 (UI) — 이벤트 생성 권한(F4: organizer/admin)을 위해 승격 ──
  await registerViaUi(page, 'E2E AD Player', email, PASSWORD);
  await promoteToOrganizer(email);

  // ── 2. 이벤트 생성 (UI 모달 — A&D 모드만 선택) ──
  // 빈 상태 CTA + 헤더 버튼 동일 라벨 — 첫 번째(헤더)로 클릭
  await page.getByRole('button', { name: /Create event/ }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Event name').fill(EVENT_NAME);
  await expect(dialog.getByLabel('Slug')).toHaveValue(EVENT_SLUG);
  // 기본 체크 Jeopardy 해제 → Attack & Defense만 선택
  await dialog.getByLabel('Jeopardy').uncheck();
  await dialog.getByLabel('Attack & Defense').check();
  await dialog.getByRole('button', { name: 'Create event' }).click();

  // 생성 후 이벤트 보드로 이동
  await expect(page).toHaveURL(new RegExp(`/events/${EVENT_SLUG}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(EVENT_NAME);

  // ── 3. 팀 생성 + 이벤트 live 전이 (API — 빠른 시드; A&D 페이지 진입 전에
  //     완료해야 페이지 로드 시 live 상태 배지가 반사된다) ──
  const teamRes = await page.request.post(`/api/events/${EVENT_SLUG}/teams`, {
    data: { name: TEAM_NAME },
  });
  expect(teamRes.status()).toBe(201);
  await goLive(page, EVENT_SLUG);

  // ── 4. 모드 내비게이션 링크 (고아 라우트 수정) → A&D 페이지 진입 ──
  const adLink = page.getByRole('link', { name: 'Attack & Defense' });
  await expect(adLink).toBeVisible();
  await adLink.click();
  await expect(page).toHaveURL(
    new RegExp(`/events/${EVENT_SLUG}/attack-defense$`),
  );
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'Attack & Defense',
  );
  // 상태 반사: 헤더에 Live 배지 (리뷰 MEDIUM #3)
  await expect(page.getByText('Live', { exact: true })).toBeVisible();

  // ── 5. 서비스 생성 (UI 폼) ──
  const createForm = page.getByRole('form', { name: 'Create a service' });
  await expect(createForm).toBeVisible();
  await createForm.getByLabel('Service name').fill(SERVICE_NAME);
  // 회귀 단정: 제출 버튼이 원시 키 'ad.create'가 아닌 문자열 라벨 (리뷰 L1)
  await expect(
    createForm.getByRole('button', { name: 'Create service' }),
  ).toBeVisible();
  await createForm.getByRole('button', { name: 'Create service' }).click();
  await expect(
    page.getByText(`Service "${SERVICE_NAME}" created`),
  ).toBeVisible();

  // 서비스 카드 표시 (방어 상태 섹션 — 헬스 인디케이터 포함)
  const card = page.locator('[data-testid^="ad-service-"]', {
    hasText: SERVICE_NAME,
  });
  await expect(card).toBeVisible();
  // 헬스 인디케이터: 워커 체크 전 'Unknown' → 체크 후 Healthy/Down
  const health = card.getByTestId('ad-service-health');
  await expect(health).toBeVisible();
  await expect(health).toHaveText(/Healthy|Down|Unknown/);
  // 증거 스크린샷 1: 서비스 카드 (방어 상태)
  await page.screenshot({
    path: path.join(SHOTS, '05-ad-service-card.png'),
  });

  // ── 6. 공격 제출 (UI — 공격 Dialog-open → 대상 선택 + 근거) ──
  await page.getByRole('button', { name: 'Submit an attack' }).click();
  const attackDialog = page.getByRole('dialog');
  const attackForm = attackDialog.getByRole('form', {
    name: 'Submit an attack',
  });
  await expect(attackForm).toBeVisible();
  // Radix Select — 트리거를 열어 대상 선택 (플레이스홀더는 옵션이 아님)
  await attackForm.getByLabel('Target service').click();
  await page.getByRole('option', { name: new RegExp(SERVICE_NAME) }).click();
  await attackForm.getByLabel('Evidence').fill(ATTACK_EVIDENCE);
  await attackForm.getByRole('button', { name: 'Submit attack' }).click();
  // 자사 서비스 공격 → half_points 정책: 기본 100점의 절반 +50점
  await expect(
    page.getByText('Attack succeeded! +50 pts'),
  ).toBeVisible();

  // ── 7. 리더보드에 공격 점수 반영 (A&D 페이지 리더보드 섹션) ──
  const teamRow = page.getByRole('row', { name: new RegExp(TEAM_NAME) });
  await expect(teamRow).toBeVisible();
  await expect(teamRow).toContainText('50');
  // 증거 스크린샷 2: 공격 후 A&D 리더보드
  await page.screenshot({
    path: path.join(SHOTS, '06-ad-leaderboard-after-attack.png'),
  });
});

test('A&D 상태 반사: finished 이벤트에서 액션 비활성', async ({ page }) => {
  const slug = `e2e-ad-finished-${RUN}`;

  // 회원가입 먼저 (API 시드는 세션 쿠키 필요 — page.request는 브라우저
  // 컨텍스트의 세션을 공유한다). 이벤트/API 생성 권한(F4)을 위해 승격.
  const finishedEmail = `e2e-ad-finished-${RUN}@flagstorm.test`;
  await registerViaUi(page, 'E2E AD Finished', finishedEmail, PASSWORD);
  await promoteToOrganizer(finishedEmail);

  // 이벤트 + 팀 + 서비스 (API 시드), live → finished 전이
  const eventRes = await page.request.post('/api/events', {
    data: { slug, name: 'E2E AD Finished Event', modes: ['attack_defense'] },
  });
  expect(eventRes.status()).toBe(201);

  const teamRes = await page.request.post(`/api/events/${slug}/teams`, {
    data: { name: 'Finished Squad' },
  });
  expect(teamRes.status()).toBe(201);

  const svcRes = await page.request.post(`/api/events/${slug}/services`, {
    data: {
      name: 'Finished Service',
      protocol: 'http',
      internalPort: 8080,
    },
  });
  expect(svcRes.status()).toBe(201);

  // draft → published → live → finished (유효 전이 체인)
  for (const status of ['published', 'live', 'finished']) {
    const res = await page.request.patch(`/api/events/${slug}/status`, {
      data: { status },
    });
    expect(res.status()).toBe(200);
  }

  // A&D 페이지 직접 진입
  await page.goto(`/events/${slug}/attack-defense`);

  // 상태 배지: Finished (리뷰 MEDIUM #3 — 종료 상태 표시)
  await expect(page.getByText('Finished', { exact: true })).toBeVisible();
  // 비활성 안내 문구
  await expect(
    page.getByText(
      /service and attack actions are available while the event is live or published/,
    ),
  ).toBeVisible();

  // 생성 폼 비활성
  const createForm = page.getByRole('form', { name: 'Create a service' });
  await expect(createForm.getByLabel('Service name')).toBeDisabled();
  await expect(
    createForm.getByRole('button', { name: 'Create service' }),
  ).toBeDisabled();

  // 서비스 카드 관리 버튼 비활성
  const card = page.locator('[data-testid^="ad-service-"]', {
    hasText: 'Finished Service',
  });
  await expect(card).toBeVisible();
  await expect(
    card.getByRole('button', { name: 'Restart', exact: true }),
  ).toBeDisabled();
  await expect(
    card.getByRole('button', { name: 'Delete', exact: true }),
  ).toBeDisabled();
  await expect(
    card.getByRole('button', { name: 'Attack', exact: true }),
  ).toBeDisabled();

  // 공격 폼 비활성 (공격 제출 Dialog를 열어 검증)
  await page.getByRole('button', { name: 'Submit an attack' }).click();
  const attackForm = page
    .getByRole('dialog')
    .getByRole('form', { name: 'Submit an attack' });
  await expect(attackForm.getByLabel('Target service')).toBeDisabled();
  await expect(attackForm.getByLabel('Evidence')).toBeDisabled();
  await expect(
    attackForm.getByRole('button', { name: 'Submit attack' }),
  ).toBeDisabled();

  // 증거 스크린샷 3: 종료 이벤트 — 비활성 액션
  await page.screenshot({
    path: path.join(SHOTS, '07-ad-finished-disabled-actions.png'),
  });
});