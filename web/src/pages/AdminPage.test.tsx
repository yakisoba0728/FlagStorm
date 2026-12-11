/**
 * AdminPage 컴포넌트 테스트 — 페이지 헤더/탭 구조, 이벤트 상태 변경, 탭
 * 전환, 오류 상태 흐름을 fetch 스텁으로 검증한다.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event } from '@flagstorm/shared';
import { I18nProvider } from '../i18n';
import AdminPage from './AdminPage';

const EVENT: Event = {
  id: 'e1',
  slug: 'demo-ctf',
  name: 'Demo CTF',
  description: null,
  status: 'draft',
  modes: ['jeopardy'],
  config: { teamPlay: 'team', rateLimits: { submissionsPerMinPerTeam: 60 } },
  scoringRules: [],
  defaultLocale: 'ko',
  eventDomain: null,
  startsAt: null,
  endsAt: null,
  createdBy: 'u1',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

const STATS = {
  submissionIntensity: [],
  solveRate: { overall: 0, byChallenge: [] },
  categoryDistribution: [],
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderAdminPage(options?: { eventStatus?: number }) {
  const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/announcements')) return jsonResponse(200, { announcements: [] });
    if (u.includes('/stats')) return jsonResponse(200, STATS);
    if (u.includes('/challenges')) return jsonResponse(200, { challenges: [] });
    if (u.includes('/events/')) return jsonResponse(options?.eventStatus ?? 200, EVENT);
    return jsonResponse(200, {});
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <MemoryRouter initialEntries={['/admin/events/demo-ctf']}>
          <Routes>
            <Route path="/admin/events/:slug" element={<AdminPage />} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

function calledUrls(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map(([url]) => String(url));
}

describe('AdminPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('이벤트 헤더(이름·상태 배지)와 6개 탭을 렌더링한다', async () => {
    const { fetchMock } = renderAdminPage();
    const heading = await screen.findByRole('heading', { level: 1, name: '대회 운영' });
    expect(screen.getByText(/Demo CTF/)).toBeInTheDocument();
    // draft 상태 배지 (home.statusDraft) — 헤더 행 내 배지로 한정
    // (개요 탭의 상태 셀렉트 옵션에도 '초안'이 있으므로 within으로 스코프)
    const headerRow = heading.parentElement;
    expect(headerRow).not.toBeNull();
    expect(within(headerRow!).getByText('초안')).toBeInTheDocument();
    for (const tab of ['개요', '챌린지', '팀', '사용자', '감사', '시스템']) {
      expect(screen.getByRole('tab', { name: tab })).toBeInTheDocument();
    }
    // 기본 개요 탭 — 공지 + 통계 쿼리가 발생한다
    await waitFor(() => {
      const u = calledUrls(fetchMock);
      expect(u.some((x) => x.includes('/announcements'))).toBe(true);
      expect(u.some((x) => x.includes('/stats'))).toBe(true);
    });
  });

  it('이벤트 상태 셀렉트 변경 시 PATCH /status를 호출한다', async () => {
    const { fetchMock } = renderAdminPage();
    const select = await screen.findByRole('combobox', { name: '대회 상태' });
    fireEvent.change(select, { target: { value: 'published' } });
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes('/status') &&
          (init as RequestInit | undefined)?.method === 'PATCH',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String((call?.[1] as RequestInit).body))).toEqual({
        status: 'published',
      });
    });
  });

  it('챌린지 탭으로 전환하면 문제 목록 쿼리와 관리 UI가 보인다', async () => {
    const { fetchMock } = renderAdminPage();
    // Radix Tabs는 mouseDown으로 활성화된다 (jsdom에서 click 대신)
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '챌린지' }));
    await waitFor(() => {
      expect(calledUrls(fetchMock).some((x) => x.includes('/challenges'))).toBe(true);
    });
    // 빈 목록 — EmptyState + 새 문제 액션
    expect(
      await screen.findByText('아직 문제가 없습니다. 첫 문제를 추가해 보세요'),
    ).toBeInTheDocument();
  });

  it('대회를 찾을 수 없으면 오류 상태와 재시도 버튼을 표시한다', async () => {
    const { fetchMock } = renderAdminPage({ eventStatus: 404 });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('대회를 찾을 수 없습니다')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(
        calledUrls(fetchMock).filter((x) => x.includes('/events/demo-ctf')).length,
      ).toBeGreaterThanOrEqual(2);
    });
  });
});