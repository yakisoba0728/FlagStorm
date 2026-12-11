import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { promoteToOrganizer, registerViaUi } from './helpers';

/**
 * FlagStorm M1 브라우저 E2E — 핵심 Jeopardy 플로우.
 *
 * 커버 behaviors:
 *  1. 회원가입 → 로그아웃 → 로그인 (UI)
 *  2. 이벤트 생성 (Jeopardy 모드, UI 모달)
 *  3. 문제 추가 (관리자 UI — static flag)
 *  4. 이벤트 상태를 published로 전이 (관리자 UI — 제출 게이트)
 *  5. 팀 생성 (API — 팀 생성/조인 UI는 team-flow.spec.ts가 커버)
 *  6. 오답 제출 → 오류 피드백 / 정답 제출 → 성공 피드백 + 점수 (UI 모달)
 *  7. 리더보드에 팀 점수 반영 (UI)
 *  8. 두 번째 사용자가 조인 코드로 기존 팀 Join (API join + UI 리더보드 확인)
 *
 * 셀렉터 원칙: role/text 기반(getByRole/getByLabel) 우선, id 셀렉터는
 * 폼 필드가 명시적 id를 갖는 경우만 사용.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 증거 스크린샷 저장 위치: <repo>/.omc/reviews/screenshots (web/e2e → repo는 2단계) */
const SHOTS = path.resolve(HERE, '../../.omc/reviews/screenshots');

/** 실행 단위 고유 접미사 — 같은 DB에 반복 실행해도 slug/email 충돌 없음 */
const RUN = Date.now().toString(36);

const PASSWORD = 'e2e-password-123';
// 이름에 RUN 포함 — 모달의 슬러그 자동 생성(e2e-jeopardy-<run>)과 일치
const EVENT_NAME = `E2E Jeopardy ${RUN}`;
const EVENT_SLUG = `e2e-jeopardy-${RUN}`;
const CHALLENGE_TITLE = 'Welcome to FlagStorm';
const CHALLENGE_SLUG = 'welcome';
const CHALLENGE_DESCRIPTION = 'Solve the welcome challenge to earn your first points.';
const CORRECT_FLAG = 'FLAG{e2e_first_blood}';
const TEAM_NAME = 'E2E Alpha';

test('core Jeopardy flow: register → login → event → challenge → team → solve → leaderboard', async ({
  page,
}) => {
  const email = `e2e-main-${RUN}@flagstorm.test`;

  // ── 1. 회원가입 (UI) — 이벤트 생성 권한(F4: organizer/admin)을 위해 승격 ──
  await registerViaUi(page, 'E2E Player', email, PASSWORD);
  await promoteToOrganizer(email);

  // ── 2. 로그아웃 → 로그인 (UI) — "register → login" 요건 명시적 커버 ──
  // 새 셸: 로그아웃은 사용자 드롭다운 메뉴 아이템에 위치
  await page.getByRole('button', { name: /E2E Player/ }).click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible();

  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  // 헤더에도 'Log in' 버튼이 있으므로 폼(메인)으로 스코프
  await page.getByRole('main').getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  // 새 셸: 헤더 사용자 메뉴 트리거에 표시 이름 노출
  await expect(page.getByRole('button', { name: /E2E Player/ })).toBeVisible();

  // ── 3. 이벤트 생성 (UI 모달, Jeopardy 모드 기본 체크) ──
  // 빈 상태 CTA + 헤더 버튼 동일 라벨 — 첫 번째(헤더)로 클릭
  await page.getByRole('button', { name: /Create event/ }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Event name').fill(EVENT_NAME);
  // 슬러그 자동 생성 확인 (이름 → kebab-case)
  await expect(dialog.getByLabel('Slug')).toHaveValue(EVENT_SLUG);
  // Jeopardy 모드 기본 체크 확인
  await expect(dialog.getByLabel('Jeopardy')).toBeChecked();
  await dialog.getByRole('button', { name: 'Create event' }).click();

  // 생성 후 이벤트 보드로 이동
  await expect(page).toHaveURL(new RegExp(`/events/${EVENT_SLUG}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(EVENT_NAME);

  // ── 4. 문제 추가 (관리자 UI — static flag) ──
  // 새 셸: 보드 헤더의 Admin 링크 (organizer/admin만 표시)
  await page.getByRole('link', { name: 'Admin' }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/events/${EVENT_SLUG}$`));
  // 새 어드민 UI는 탭 기반 — 챌린지 탭으로 전환 후 생성 버튼 클릭
  await page.getByRole('tab', { name: 'Challenges' }).click();
  // 어드민: 툴바 + 빈 상태 두 버튼 존재 — 첫 번째(툴바)로 클릭
  await page.getByRole('button', { name: /New challenge/ }).first().click();

  const challengeForm = page.getByRole('form', { name: 'New challenge' });
  await expect(challengeForm).toBeVisible();
  await challengeForm.getByLabel('Title', { exact: true }).fill(CHALLENGE_TITLE);
  await challengeForm.getByLabel('Slug', { exact: true }).fill(CHALLENGE_SLUG);
  // 서버 계약: description min(1) — 빈 값이면 400 (증거: 스펙 작성 시 발견)
  await challengeForm.getByLabel('Description').fill(CHALLENGE_DESCRIPTION);
  await challengeForm.getByLabel('Flag value').fill(CORRECT_FLAG);
  await challengeForm.getByRole('button', { name: 'Create challenge' }).click();

  // 저장 후 폼 닫힘 + 관리자 문제 목록에 항목 표시 (Edit 버튼)
  await expect(challengeForm).toBeHidden();
  await expect(
    page.getByRole('button', { name: `Edit ${CHALLENGE_TITLE}` }),
  ).toBeVisible();

  // ── 5. 이벤트 상태 전이 검증 (제출 게이트: live/published만 허용) ──
  // 이벤트는 생성 시 published 기본 — 상태 변경 UI 검증을 위해 published→live.
  // 상태 셀렉트는 개요 탭 — 비활성 탭은 마운트 해제되므로 먼저 전환
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.locator('#event-status-select').selectOption('live');
  // 전이 반영 확인 — 토스트는 4초 후 소멸해 타이밍에 취약하므로 셀렉트 값으로
  // 단정한다 (토스트 가시성 자체는 team-flow의 status 영역 단정으로 커버).
  await expect(page.locator('#event-status-select')).toHaveValue('live');

  // ── 6. 팀 생성 (API — UI 팀 생성/조인 커버리지는 team-flow.spec.ts) ──
  const teamRes = await page.request.post(
    `/api/events/${EVENT_SLUG}/teams`,
    { data: { name: TEAM_NAME } },
  );
  expect(teamRes.status()).toBe(201);
  const team = await teamRes.json();
  expect(team.name).toBe(TEAM_NAME);
  expect(team.joinCode).toMatch(/^[A-Z0-9]{8}$/);

  // ── 7. 보드에서 문제 열기 → 오답 → 정답 (UI 모달) ──
  // 새 셸: Admin 헤더의 'Event board' 링크로 보드로 복귀
  await page.getByRole('link', { name: /Event board/ }).click();
  await expect(page).toHaveURL(new RegExp(`/events/${EVENT_SLUG}$`));
  // 증거 스크린샷 1: 문제 보드 (카드 그리드)
  await page.screenshot({ path: path.join(SHOTS, '01-event-board-with-challenges.png') });

  await page
    .getByRole('button', { name: `Open challenge ${CHALLENGE_TITLE}` })
    .click();
  const modal = page.getByRole('dialog');
  await expect(modal).toBeVisible();
  await expect(modal.getByRole('heading', { level: 2 })).toHaveText(CHALLENGE_TITLE);
  await expect(modal).toContainText('100 pts');

  // 폼과 input이 같은 접근성 이름('Submit flag') — textbox 역할로 한정
  const flagInput = modal.getByRole('textbox', { name: 'Submit flag' });
  const feedback = modal.locator('[data-testid="submit-feedback"]');

  // 오답 → 오류 피드백
  await flagInput.fill('FLAG{not_the_flag}');
  await modal.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(feedback).toHaveText('Incorrect flag. Try again');

  // 정답 → 성공 피드백 + 점수 (첫 풀이 → "First blood!", 기본 보너스 0 → +100)
  await flagInput.fill(CORRECT_FLAG);
  await modal.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(feedback).toHaveText(/First blood! \+100 pts/);
  // 증거 스크린샷 2: 문제 모달 + 정답 제출 피드백
  await page.screenshot({ path: path.join(SHOTS, '02-challenge-modal-solved.png') });

  // 모달 닫기 → 카드가 solved 상태로 갱신
  // exact: 헤더 X 버튼('Close dialog')과 구분 (부분 일치 충돌 방지)
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(
    page.getByRole('button', { name: `Open challenge ${CHALLENGE_TITLE}` }),
  ).toContainText('Solved');

  // ── 8. 리더보드에 팀 점수 반영 (UI) ──
  await page.getByRole('link', { name: 'Leaderboard' }).click();
  await expect(page).toHaveURL(new RegExp(`/events/${EVENT_SLUG}/leaderboard$`));
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    `Leaderboard — ${EVENT_NAME}`,
  );

  const teamRow = page.getByRole('row', { name: new RegExp(TEAM_NAME) });
  await expect(teamRow).toBeVisible();
  await expect(teamRow).toContainText('100');
  // 내 팀 행 하이라이트 (data-my-team)
  await expect(page.locator('tr[data-my-team="true"]')).toContainText(TEAM_NAME);
  // 증거 스크린샷 3: 리더보드 + 팀 점수
  await page.screenshot({ path: path.join(SHOTS, '03-leaderboard-with-score.png') });
});

test('a second user can join an existing team with the join code', async ({
  page,
  browser,
}) => {
  const joinSlug = `e2e-join-${RUN}`;
  const hostEmail = `e2e-join-${RUN}@flagstorm.test`;

  // 팀 생성자(주최자) 사용자 — UI 회원가입. 팀을 생성하면 자동 captain-membership.
  // 이벤트/API 생성 권한(F4: organizer/admin)을 위해 승격.
  await registerViaUi(page, 'E2E Joiner', hostEmail, PASSWORD);
  await promoteToOrganizer(hostEmail);

  // 이벤트 + 팀 생성 (API — 빠른 시드; 이벤트/문제 UI 커버리지는 첫 테스트)
  const eventRes = await page.request.post('/api/events', {
    data: { slug: joinSlug, name: 'E2E Join Event', modes: ['jeopardy'] },
  });
  expect(eventRes.status()).toBe(201);

  // 제출 게이트: 이벤트는 draft로 생성됨 → published로 전이 (허용 전이 확인)
  const statusRes = await page.request.patch(`/api/events/${joinSlug}/status`, {
    data: { status: 'published' },
  });
  expect(statusRes.status()).toBe(200);
  expect((await statusRes.json()).status).toBe('published');

  const teamRes = await page.request.post(`/api/events/${joinSlug}/teams`, {
    data: { name: 'Beta Squad' },
  });
  expect(teamRes.status()).toBe(201);
  const { joinCode } = await teamRes.json();
  expect(joinCode).toMatch(/^[A-Z0-9]{8}$/);

  // Joiner: 격리된 브라우저 컨텍스트의 두 번째 사용자 (쿠키 분리)
  const joinerContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173',
  });
  const joinerPage = await joinerContext.newPage();

  const registerRes = await joinerPage.request.post('/api/auth/register', {
    data: {
      email: `e2e-joiner2-${RUN}@flagstorm.test`,
      password: PASSWORD,
      displayName: 'E2E Joiner Two',
      locale: 'en',
    },
  });
  expect(registerRes.status()).toBe(201);

  // 조인 코드로 팀 Join (API) — 소문자로 보내 정규화(trim/대문자 변환)도 검증
  const joinRes = await joinerPage.request.post(
    `/api/events/${joinSlug}/teams/join`,
    { data: { joinCode: joinCode.toLowerCase() } },
  );
  expect(joinRes.status()).toBe(201);
  const joinBody = await joinRes.json();
  expect(joinBody.team.name).toBe('Beta Squad');
  expect(joinBody.member.role).toBe('member');

  // 팀 멤버 수가 2명이 됨 (생성자 captain + joiner member)
  const teamsRes = await joinerPage.request.get(`/api/events/${joinSlug}/teams`);
  expect(teamsRes.status()).toBe(200);
  const teamsBody = await teamsRes.json();
  const beta = teamsBody.teams.find(
    (t: { name: string }) => t.name === 'Beta Squad',
  );
  expect(beta?.memberCount).toBe(2);

  // 주최자(B)가 문제 1개 생성 (API — 이벤트 생성자는 writer 권한).
  // 참고: 리더보드는 점수가 있는 팀만 표시(ZSET 기반) — joiner가 풀어야 행이 생긴다.
  const challengeRes = await page.request.post(`/api/events/${joinSlug}/challenges`, {
    data: {
      slug: 'hello',
      title: 'Hello Join',
      description: 'A tiny challenge for the joiner.',
      category: 'misc',
      points: 50,
      // 비-작성자에게는 published 문제만 노출 — joiner 뷰에서 보이려면 필요
      status: 'published',
      config: { flag: { type: 'static', value: 'FLAG{join_test}' } },
    },
  });
  expect(challengeRes.status()).toBe(201);

  // UI: joiner가 보드에서 문제를 풀어 점수 획득
  await joinerPage.goto(`/events/${joinSlug}`);
  await expect(
    joinerPage.getByRole('heading', { level: 1 }),
  ).toHaveText('E2E Join Event');
  await joinerPage
    .getByRole('button', { name: 'Open challenge Hello Join' })
    .click();
  const modal = joinerPage.getByRole('dialog');
  await modal
    .getByRole('textbox', { name: 'Submit flag' })
    .fill('FLAG{join_test}');
  await modal.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(modal.locator('[data-testid="submit-feedback"]')).toHaveText(
    /First blood! \+50 pts/,
  );

  // 모달 닫기 (열린 모달의 백드롭이 뒤 요소 클릭을 가로챔)
  // exact: 헤더 X 버튼('Close dialog')과 구분 (부분 일치 충돌 방지)
  await modal.getByRole('button', { name: 'Close', exact: true }).click();

  // UI: joiner의 리더보드에 팀 + 점수 표시
  await joinerPage.getByRole('link', { name: 'Leaderboard' }).click();
  const teamRow = joinerPage.getByRole('row', { name: /Beta Squad/ });
  await expect(teamRow).toBeVisible();
  await expect(teamRow).toContainText('50');
  // 증거 스크린샷 4: 조인 후 리더보드 (팀 점수 반영)
  await joinerPage.screenshot({
    path: path.join(SHOTS, '04-joined-team-leaderboard.png'),
  });
  await joinerContext.close();
});