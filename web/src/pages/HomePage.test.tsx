import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HomePage from './HomePage';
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

const EVENTS = [
  {
    id: 'e1',
    slug: 'autumn-ctf',
    name: 'Autumn CTF',
    description: '가을 대회',
    modes: ['jeopardy'],
    status: 'live',
    startsAt: null,
    endsAt: null,
    teamCount: 12,
    solveCount: 34,
  },
  {
    id: 'e2',
    slug: 'range-lab',
    name: 'Range Lab',
    description: null,
    modes: ['cyber_range'],
    status: 'draft',
    startsAt: null,
    endsAt: null,
  },
];

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

/** /api/events + /api/auth/me 를 URL로 분기하는 fetch 스텁 (서버 응답 래퍼 반영) */
function stubFetch(events: unknown[], me: unknown | null) {
  return vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/auth/me')) {
      return me
        ? Promise.resolve(jsonResponse(200, { user: me }))
        : Promise.resolve(jsonResponse(401, { error: 'unauthorized' }));
    }
    if (url.includes('/api/events')) {
      return Promise.resolve(jsonResponse(200, { events }));
    }
    return Promise.resolve(jsonResponse(404, { error: 'not found' }));
  });
}

function renderHomePage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <I18nProvider>
      <AuthProvider>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <HomePage />
          </MemoryRouter>
        </QueryClientProvider>
      </AuthProvider>
    </I18nProvider>,
  );
}

describe('HomePage', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('flagstorm.locale', 'ko');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('대회 카드(이름/모드/카운트)를 렌더링한다', async () => {
    vi.stubGlobal('fetch', stubFetch(EVENTS, null));
    renderHomePage();
    await waitFor(() => expect(screen.getByText('Autumn CTF')).toBeInTheDocument());
    expect(screen.getByText('Range Lab')).toBeInTheDocument();
    // 모드 배지 + 파생 카운트
    expect(screen.getByText('Jeopardy')).toBeInTheDocument();
    expect(screen.getByText(/12개 팀/)).toBeInTheDocument();
    expect(screen.getByText(/34개 문제 해결/)).toBeInTheDocument();
  });

  it('대회가 없으면 빈 상태를 보여준다', async () => {
    vi.stubGlobal('fetch', stubFetch([], null));
    renderHomePage();
    await waitFor(() =>
      expect(screen.getByText(/아직 대회가 없습니다/)).toBeInTheDocument(),
    );
  });

  it('인증 사용자에게 대회 생성 버튼을 보여준다', async () => {
    vi.stubGlobal('fetch', stubFetch(EVENTS, USER));
    renderHomePage();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /대회 만들기/ })).toBeInTheDocument(),
    );
  });

  it('비인증 사용자에게는 대회 생성 버튼을 보여주지 않는다', async () => {
    vi.stubGlobal('fetch', stubFetch(EVENTS, null));
    renderHomePage();
    await waitFor(() => expect(screen.getByText('Autumn CTF')).toBeInTheDocument());
    expect(
      screen.queryByRole('button', { name: /대회 만들기/ }),
    ).not.toBeInTheDocument();
  });
});