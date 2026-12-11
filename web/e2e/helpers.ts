import { expect, type Page } from '@playwright/test';
import { Client } from 'pg';

/**
 * E2E 공통 헬퍼 — 모드 스펙에서 반복되는 회원가입/역할 승격을 공유한다.
 *
 * 역할 승격 배경 (보안 라운드2 F4): POST /api/events는 organizer/admin 전용이다.
 * UI 회원가입은 항상 'player'로 생성하므로(role 선택 필드 없음), API/UI로
 * 이벤트를 생성하는 E2E는 사용자를 organizer로 승격해야 한다. Product에
 * player→organizer 자체 승격 경로가 없으므로(부트스트랩 없음), E2E 픽스처는
 * DB 직접 승격을 사용한다 — 앱 동작 검증은 계속 HTTP/UI 경로를 통해진다.
 */

/** E2E 전용 DB — 서버가 사용하는 Postgres (플랫폼 기본값: e2e 컨테이너 5437) */
export function e2eDatabaseUrl(): string {
  return (
    process.env.E2E_DATABASE_URL ??
    'postgres://flagstorm:flagstorm@localhost:5437/flagstorm'
  );
}

/**
 * UI 회원가입 (공통) — 로케일 English 고정 (어션 문구를 en 리소스로 단정).
 * 회원가입 성공 → 홈 리다이렉트 + 자동 로그인 (헤더에 표시 이름).
 */
export async function registerViaUi(
  page: Page,
  displayName: string,
  email: string,
  password = 'e2e-password-123',
): Promise<void> {
  // CI flake 대응: 첫 페인트에서 라벨이 지연될 수 있다(온디맨드 컴파일 등) —
  // 실패 시 한 번 재시도(reload)한다.
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.goto('/register');
    try {
      await page.getByLabel('Display name').fill(displayName, { timeout: 20000 });
      await page.getByLabel('Email').fill(email);
      await page.getByLabel('Password').fill(password);
      await page.locator('#register-locale').selectOption('en');
      await page.getByRole('button', { name: 'Create account' }).click();
      await expect(page).toHaveURL(/\/$/);
      // 새 셸: 헤더 사용자 메뉴 트리거 버튼에 표시 이름이 노출된다
      await expect(page.getByRole('button', { name: displayName })).toBeVisible();
      return;
    } catch (err) {
      if (attempt === 1) throw err;
      await page.reload();
    }
  }
}

/**
 * 가입자를 organizer로 승격한다 (DB 직접 갱신 — F4 게이트 우회 픽스처).
 * 승격 후에도 기존 세션 토큰의 role 클레임은 'player'이지만, 서버는 매 요청
 * DB에서 사용자 role을 재해석하므로 (auth 미들웨어) 즉시 반영된다.
 * 반영 확인은 호출자의 다음 API 응답으로 간접 검증된다 (이벤트 생성 201 등).
 */
export async function promoteToOrganizer(email: string): Promise<void> {
  // pg는 루트 node_modules에 호이스된 워크스페이스 의존성 — web/package.json에
  // 직접 선언되어 있지 않아도 Node 해석이 루트까지 상승한다.
  const client = new Client({ connectionString: e2eDatabaseUrl() });
  await client.connect();
  try {
    const res = await client.query(
      "UPDATE users SET role = 'organizer', updated_at = now() WHERE email = $1",
      [email.toLowerCase()],
    );
    if (res.rowCount === 0) {
      throw new Error(`promoteToOrganizer: user not found for email ${email}`);
    }
  } finally {
    await client.end();
  }
}