/**
 * UserRoleManager 컴포넌트 테스트.
 * fetch 스텁으로 사용자 목록(GET /admin/users)과 역할 변경(PATCH /admin/users/:id)
 * 응답을 제어하고, 렌더링/역할 변경 흐름을 검증한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@flagstorm/shared';
import { I18nProvider } from '../i18n';
import { UserRoleManager } from './UserRoleManager';

const USER_ALICE: User = {
  id: 'u-alice',
  email: 'alice@example.com',
  displayName: 'Alice',
  locale: 'ko',
  role: 'player',
  createdAt: '2026-12-01T00:00:00Z',
};

const USER_BOB: User = {
  id: 'u-bob',
  email: 'bob@example.com',
  displayName: 'Bob',
  locale: 'en',
  role: 'author',
  createdAt: '2026-12-01T00:00:00Z',
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderComponent() {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    if (u.includes('/admin/users') && method === 'GET') {
      return jsonResponse(200, { users: [USER_ALICE, USER_BOB] });
    }
    if (u.includes('/admin/users/') && method === 'PATCH') {
      // PATCH는 {user} 반환 — 요청 역할 반영 (테스트 단순을 위해 alice 고정 반환)
      return jsonResponse(200, { user: { ...USER_ALICE, role: 'organizer' } });
    }
    return jsonResponse(404, { message: 'not found' });
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <UserRoleManager />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('UserRoleManager', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('사용자 목록과 역할 셀렉트를 렌더링한다', async () => {
    renderComponent();
    expect(await screen.findByRole('heading', { name: '사용자 역할 관리' })).toBeInTheDocument();
    expect(await screen.findByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('alice@example.com')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();
    // 역할 셀렉트 옵션 (한국어 라벨) — 사용자별 1개씩, 총 2개
    expect(screen.getAllByRole('option', { name: '운영자' })).toHaveLength(2);
  });

  it('역할 변경 후 저장 시 PATCH /admin/users/:id를 호출한다', async () => {
    const { fetchMock } = renderComponent();
    await screen.findByText('Alice');
    // Alice의 역할을 organizer로 변경
    fireEvent.change(screen.getByLabelText('Alice의 역할'), { target: { value: 'organizer' } });
    // Alice 행의 저장 버튼 (첫 번째 '역할 저장')
    const saveButtons = screen.getAllByRole('button', { name: '역할 저장' });
    fireEvent.click(saveButtons[0]!);
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes('/admin/users/u-alice') &&
          (init as RequestInit)?.method === 'PATCH',
      );
      expect(call).toBeDefined();
      const body = JSON.parse(String((call![1] as RequestInit)?.body)) as { role: string };
      expect(body).toEqual({ role: 'organizer' });
    });
    expect(await screen.findByText(/역할이 운영자로 변경되었습니다/)).toBeInTheDocument();
  });
});