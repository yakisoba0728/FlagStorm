/**
 * AdminUsersTab 컴포넌트 테스트 — 사용자 테이블 렌더링과 역할 변경
 * (PATCH /admin/users/:userId) 흐름을 fetch 스텁으로 검증한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@flagstorm/shared';
import { I18nProvider } from '../../i18n';
import { AdminUsersTab } from './AdminUsersTab';

const USER: User = {
  id: 'u1',
  email: 'alice@example.com',
  displayName: 'Alice',
  locale: 'ko',
  role: 'player',
  createdAt: '2026-12-01T00:00:00Z',
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderTab() {
  const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/admin/users')) {
      if (( _init as RequestInit | undefined)?.method === 'PATCH') {
        return jsonResponse(200, { user: { ...USER, role: 'organizer' } });
      }
      return jsonResponse(200, { users: [USER] });
    }
    return jsonResponse(200, {});
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <AdminUsersTab />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('AdminUsersTab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('사용자 테이블을 이름/이메일/역할 셀렉트와 함께 렌더링한다', async () => {
    renderTab();
    expect(await screen.findByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('alice@example.com')).toBeInTheDocument();
    const roleSelect = screen.getByLabelText('Alice의 역할');
    expect(roleSelect).toHaveValue('player');
    // 역할 옵션 4종 (ops.users.role*)
    const options = Array.from(roleSelect.querySelectorAll('option')).map((o) => o.value);
    expect(options).toEqual(['player', 'author', 'organizer', 'admin']);
  });

  it('역할을 변경하고 저장하면 PATCH /admin/users/:userId를 호출한다', async () => {
    const { fetchMock } = renderTab();
    const roleSelect = await screen.findByLabelText('Alice의 역할');
    fireEvent.change(roleSelect, { target: { value: 'organizer' } });
    fireEvent.click(screen.getByRole('button', { name: '역할 저장' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes('/admin/users/u1') &&
          (init as RequestInit | undefined)?.method === 'PATCH',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String((call?.[1] as RequestInit).body))).toEqual({
        role: 'organizer',
      });
    });
  });
});