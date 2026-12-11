import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import LoginPage from './LoginPage';
import { AuthProvider } from '../auth/AuthContext';
import { I18nProvider } from '../i18n';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const USER = {
  id: 'u1',
  email: 'player@test.flagstorm',
  displayName: 'Player One',
  locale: 'ko' as const,
  role: 'player' as const,
  createdAt: '2026-12-01T00:00:00Z',
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderLoginPage() {
  return render(
    <I18nProvider>
      <AuthProvider>
        <MemoryRouter initialEntries={['/login']}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/" element={<div>HOME</div>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </I18nProvider>,
  );
}

describe('LoginPage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('flagstorm.locale', 'ko');
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('이메일/비밀번호 폼과 제출 버튼을 렌더링', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: { code: 'unauthorized', message: 'x' } }));
    renderLoginPage();
    expect(screen.getByLabelText('이메일')).toBeInTheDocument();
    expect(screen.getByLabelText('비밀번호')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '로그인' })).toBeInTheDocument();
    // findBy — AuthProvider의 /me 비동기 해결을 act 범위 내에서 대기
    expect(
      await screen.findByRole('heading', { level: 1, name: '로그인' }),
    ).toBeInTheDocument();
  });

  it('유효하지 않은 입력은 인라인 오류를 표시하고 API를 호출하지 않음', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: { code: 'unauthorized', message: 'x' } }));
    renderLoginPage();
    fireEvent.change(screen.getByLabelText('이메일'), { target: { value: 'not-an-email' } });
    fireEvent.change(screen.getByLabelText('비밀번호'), { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: '로그인' }));

    expect(await screen.findByText('올바른 이메일 주소를 입력하세요')).toBeInTheDocument();
    expect(screen.getByText('비밀번호는 최소 8자 이상이어야 합니다')).toBeInTheDocument();
    expect(screen.getByLabelText('이메일')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('비밀번호')).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/auth/login'))).toBe(false),
    );
  });

  it('성공 시 로그인 API 호출 + 환영 토스트 + 홈 이동', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes('/auth/me')) {
        return Promise.resolve(jsonResponse(401, { error: { code: 'unauthorized', message: 'x' } }));
      }
      return Promise.resolve(jsonResponse(200, { user: USER, token: 'tok-1' }));
    });
    renderLoginPage();
    fireEvent.change(screen.getByLabelText('이메일'), { target: { value: 'player@test.flagstorm' } });
    fireEvent.change(screen.getByLabelText('비밀번호'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: '로그인' }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/auth/login'))).toBe(true));
    const loginCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/auth/login'));
    expect(JSON.parse(String(loginCall?.[1]?.body))).toMatchObject({
      email: 'player@test.flagstorm',
      password: 'password123',
    });
    expect(await screen.findByText('HOME')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith('Player One님, 환영합니다');
  });

  it('401 응답 시 자격 증명 오류 토스트', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(401, { error: { code: 'unauthorized', message: 'Invalid credentials' } }),
    );
    renderLoginPage();
    fireEvent.change(screen.getByLabelText('이메일'), { target: { value: 'player@test.flagstorm' } });
    fireEvent.change(screen.getByLabelText('비밀번호'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: '로그인' }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('이메일 또는 비밀번호가 올바르지 않습니다'),
    );
  });
});