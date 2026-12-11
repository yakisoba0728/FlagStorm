import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WatchPage from './WatchPage';
import { AuthProvider } from '../auth/AuthContext';
import { I18nProvider } from '../i18n';

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

const EVENT = {
  id: 'e1',
  slug: 'demo',
  name: '데모 대회',
  description: null,
  status: 'live',
  modes: ['jeopardy'],
  config: {},
  scoringRules: [],
  defaultLocale: 'ko',
  eventDomain: null,
};

const LEADERBOARD = {
  eventId: 'e1',
  updatedAt: '2026-12-01T00:00:00Z',
  entries: [
    {
      rank: 1,
      teamId: 't1',
      teamSlug: 'alpha',
      teamName: 'Alpha Squad',
      total: 250,
      breakdown: { jeopardy: 250, bonus: 0 },
    },
  ],
};

function renderWatchPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <I18nProvider>
      <AuthProvider>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/events/demo/watch']}>
            <Routes>
              <Route path="/events/:slug/watch" element={<WatchPage />} />
              <Route path="/" element={<div>HOME</div>} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </AuthProvider>
    </I18nProvider>,
  );
}

describe('WatchPage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('flagstorm.locale', 'ko');
    // 실제 WS 연결 시도 방지 — 연결 실패 → 폴링 폴백 경로 검증
    vi.stubGlobal(
      'WebSocket',
      class FakeWebSocket {
        readyState = 0;
        onopen: (() => void) | null = null;
        onmessage: ((ev: MessageEvent) => void) | null = null;
        onerror: (() => void) | null = null;
        onclose: (() => void) | null = null;
        send(): void {}
        close(): void {}
      },
    );
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('리더보드 + 실시간 피드 섹션과 폴링 배지를 렌더링', async () => {
    fetchMock.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/auth/me')) {
        return Promise.resolve(jsonResponse(401, { error: { code: 'unauthorized', message: 'x' } }));
      }
      if (u.includes('/leaderboard')) {
        return Promise.resolve(jsonResponse(200, LEADERBOARD));
      }
      return Promise.resolve(jsonResponse(200, EVENT));
    });
    renderWatchPage();

    expect(
      await screen.findByRole('heading', { level: 1, name: '관전 모드' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/데모 대회/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '공개 리더보드' })).toBeInTheDocument();
    expect(await screen.findByText('Alpha Squad')).toBeInTheDocument();
    // 총점 + 모드별 분해(jeopardy) 셀 모두 250 — 둘 이상 렌더링 확인
    expect(screen.getAllByText('250').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('heading', { name: '실시간 피드' })).toBeInTheDocument();
    expect(screen.getByText('아직 피드 항목이 없습니다')).toBeInTheDocument();
    // WS 미연결 → 폴링 폴백 배지 (FR-R3)
    expect(screen.getByText('새로고침 중')).toBeInTheDocument();
  });

  it('대회를 찾을 수 없으면 오류 상태 + 홈 복귀 버튼', async () => {
    fetchMock.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/auth/me')) {
        return Promise.resolve(jsonResponse(401, { error: { code: 'unauthorized', message: 'x' } }));
      }
      return Promise.resolve(jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } }));
    });
    renderWatchPage();

    expect(await screen.findByText('대회를 찾을 수 없습니다')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '홈으로' }));
    expect(await screen.findByText('HOME')).toBeInTheDocument();
  });

  it('리더보드 REST 실패 시 오류 상태 + 재시도 버튼 (NFR-4)', async () => {
    fetchMock.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/auth/me')) {
        return Promise.resolve(jsonResponse(401, { error: { code: 'unauthorized', message: 'x' } }));
      }
      if (u.includes('/leaderboard')) {
        return Promise.resolve(jsonResponse(500, { error: { code: 'internal_error', message: 'boom' } }));
      }
      return Promise.resolve(jsonResponse(200, EVENT));
    });
    renderWatchPage();

    expect(await screen.findByText('오류가 발생했습니다')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/leaderboard'))).toBe(true),
    );
  });
});