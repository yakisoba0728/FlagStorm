import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Layout } from './Layout';
import { AuthProvider } from '../auth/AuthContext';
import { I18nProvider } from '../i18n';

const USER = {
  id: 'u1',
  email: 'org@test.flagstorm',
  displayName: '테스터 운영자',
  locale: 'ko' as const,
  role: 'organizer' as const,
  createdAt: '2026-12-01T00:00:00Z',
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function stubFetch(me: unknown | null) {
  return vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/auth/me')) {
      return me
        ? Promise.resolve(jsonResponse(200, { user: me }))
        : Promise.resolve(jsonResponse(401, { error: 'unauthorized' }));
    }
    return Promise.resolve(jsonResponse(404, { error: 'not found' }));
  });
}

function renderLayout() {
  return render(
    <I18nProvider>
      <AuthProvider>
        <MemoryRouter>
          <Routes>
            <Route element={<Layout />}>
              <Route index element={<div>LAYOUT CHILD</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </I18nProvider>,
  );
}

describe('Layout', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('flagstorm.locale', 'ko');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('셸(로고/네비/본문 Outlet/푸터)을 렌더링한다', async () => {
    vi.stubGlobal('fetch', stubFetch(null));
    renderLayout();
    expect(screen.getByText('LAYOUT CHILD')).toBeInTheDocument();
    // 로고 + 푸터에 앱 이름이 모두 노출됨
    expect(screen.getAllByText('FlagStorm').length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /홈/ })).toBeInTheDocument();
    // 푸터
    expect(screen.getByText('Apache-2.0')).toBeInTheDocument();
  });

  it('비인증: 로그인/회원가입 버튼을 보여준다', async () => {
    vi.stubGlobal('fetch', stubFetch(null));
    renderLayout();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '로그인' })).toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: '회원가입' })).toBeInTheDocument();
  });

  it('인증: 사용자 메뉴 트리거에 표시 이름을 보여준다', async () => {
    vi.stubGlobal('fetch', stubFetch(USER));
    renderLayout();
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /테스터 운영자/ }),
      ).toBeInTheDocument(),
    );
  });

  it('테마 전환 버튼이 data-theme을 토글한다', async () => {
    vi.stubGlobal('fetch', stubFetch(null));
    renderLayout();
    const toggle = await waitFor(() =>
      screen.getByRole('button', { name: '테마 전환' }),
    );
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    fireEvent.click(toggle);
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(localStorage.getItem('flagstorm.theme')).toBe('light');
  });

  it('언어 세그먼트 KO/EN이 aria-pressed로 상태를 노출한다', async () => {
    vi.stubGlobal('fetch', stubFetch(null));
    renderLayout();
    const ko = await waitFor(() => screen.getByRole('button', { name: 'KO' }));
    expect(ko).toHaveAttribute('aria-pressed', 'true');
    const en = screen.getByRole('button', { name: 'EN' });
    expect(en).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(en);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'EN' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
  });
});