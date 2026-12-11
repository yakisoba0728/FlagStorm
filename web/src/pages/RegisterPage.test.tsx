import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import RegisterPage from './RegisterPage';
import { AuthProvider } from '../auth/AuthContext';
import { I18nProvider } from '../i18n';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const USER = {
  id: 'u2',
  email: 'new@test.flagstorm',
  displayName: 'New Player',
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

function renderRegisterPage() {
  return render(
    <I18nProvider>
      <AuthProvider>
        <MemoryRouter initialEntries={['/register']}>
          <Routes>
            <Route path="/register" element={<RegisterPage />} />
            <Route path="/" element={<div>HOME</div>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </I18nProvider>,
  );
}

describe('RegisterPage', () => {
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

  it('표시 이름/이메일/비밀번호/언어 폼을 렌더링', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: { code: 'unauthorized', message: 'x' } }));
    renderRegisterPage();
    expect(screen.getByLabelText('표시 이름')).toBeInTheDocument();
    expect(screen.getByLabelText('이메일')).toBeInTheDocument();
    expect(screen.getByLabelText('비밀번호')).toBeInTheDocument();
    expect(screen.getByLabelText('언어')).toBeInTheDocument();
    // findBy — AuthProvider의 /me 비동기 해결을 act 범위 내에서 대기
    expect(
      await screen.findByRole('heading', { level: 1, name: '회원가입' }),
    ).toBeInTheDocument();
  });

  it('빈/유효하지 않은 입력은 인라인 오류를 표시하고 API를 호출하지 않음', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: { code: 'unauthorized', message: 'x' } }));
    renderRegisterPage();
    fireEvent.change(screen.getByLabelText('이메일'), { target: { value: 'bad' } });
    fireEvent.change(screen.getByLabelText('비밀번호'), { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: '가입하기' }));

    expect(await screen.findByText('표시 이름을 입력하세요')).toBeInTheDocument();
    expect(screen.getByText('올바른 이메일 주소를 입력하세요')).toBeInTheDocument();
    expect(screen.getByText('비밀번호는 최소 8자 이상이어야 합니다')).toBeInTheDocument();
    expect(screen.getByLabelText('이메일')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('비밀번호')).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/auth/register'))).toBe(false),
    );
  });

  it('성공 시 가입 API 호출(현재 로케일 포함) + 환영 토스트 + 홈 이동', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes('/auth/me')) {
        return Promise.resolve(jsonResponse(401, { error: { code: 'unauthorized', message: 'x' } }));
      }
      return Promise.resolve(jsonResponse(200, { user: USER, token: 'tok-2' }));
    });
    renderRegisterPage();
    fireEvent.change(screen.getByLabelText('표시 이름'), { target: { value: '  New Player  ' } });
    fireEvent.change(screen.getByLabelText('이메일'), { target: { value: 'new@test.flagstorm' } });
    fireEvent.change(screen.getByLabelText('비밀번호'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: '가입하기' }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/auth/register'))).toBe(true),
    );
    const regCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/auth/register'));
    expect(JSON.parse(String(regCall?.[1]?.body))).toMatchObject({
      email: 'new@test.flagstorm',
      password: 'password123',
      displayName: 'New Player',
      locale: 'ko',
    });
    expect(await screen.findByText('HOME')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith('New Player님, 환영합니다');
  });

  it('409(이메일 중복) 시 중복 이메일 토스트', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(409, { error: { code: 'email_taken', message: 'Email already registered' } }),
    );
    renderRegisterPage();
    fireEvent.change(screen.getByLabelText('표시 이름'), { target: { value: 'New Player' } });
    fireEvent.change(screen.getByLabelText('이메일'), { target: { value: 'new@test.flagstorm' } });
    fireEvent.change(screen.getByLabelText('비밀번호'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: '가입하기' }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('이미 사용 중인 이메일입니다'),
    );
  });
});