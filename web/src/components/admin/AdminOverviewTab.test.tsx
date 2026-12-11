/**
 * AdminOverviewTab 컴포넌트 테스트 — 상태 전이(PATCH /status)와 공지 발행
 * (POST /announcements) 흐름을 fetch 스텁으로 검증한다.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event } from '@flagstorm/shared';
import { I18nProvider } from '../../i18n';
import { AdminOverviewTab } from './AdminOverviewTab';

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

function renderOverview(event: Event = EVENT) {
  const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/announcements')) {
      return jsonResponse(200, {
        announcements: [
          {
            id: 'a1',
            eventId: 'e1',
            title: '대회 시작',
            body: '오늘 10시에 시작합니다',
            priority: 'urgent',
            publishedAt: '2026-12-01T09:00:00Z',
            createdBy: 'u1',
          },
        ],
      });
    }
    if (u.includes('/stats')) return jsonResponse(200, STATS);
    if (u.includes('/events/')) return jsonResponse(200, event);
    return jsonResponse(200, {});
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <AdminOverviewTab event={event} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('AdminOverviewTab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('현재 상태와 허용 전이 옵션을 담은 상태 셀렉트를 렌더링한다', async () => {
    renderOverview();
    const select = await screen.findByRole('combobox', { name: '대회 상태' });
    expect(select).toHaveValue('draft');
    // draft → published/archived 전이 옵션 (공유 계약 EVENT_STATUS_TRANSITIONS)
    const options = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(options).toEqual(['draft', 'published', 'archived']);
  });

  it('상태를 변경하면 PATCH /status를 호출한다', async () => {
    const { fetchMock } = renderOverview();
    const select = await screen.findByRole('combobox', { name: '대회 상태' });
    fireEvent.change(select, { target: { value: 'published' } });
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes('/status') &&
          (init as RequestInit | undefined)?.method === 'PATCH',
      );
      expect(call).toBeDefined();
    });
  });

  it('공지를 발행하면 POST /announcements를 호출하고 폼을 리셋한다', async () => {
    const { fetchMock } = renderOverview();
    const titleInput = await screen.findByLabelText('공지 제목');
    fireEvent.change(titleInput, { target: { value: '휴식 시간' } });
    fireEvent.change(screen.getByLabelText('내용'), {
      target: { value: '30분 후 재개' },
    });
    fireEvent.click(screen.getByRole('button', { name: '공지 게시' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes('/announcements') &&
          (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String((call?.[1] as RequestInit).body))).toEqual({
        title: '휴식 시간',
        body: '30분 후 재개',
        priority: 'info',
      });
    });
    // 발행 성공 후 폼 리셋
    await waitFor(() => {
      expect((screen.getByLabelText('공지 제목') as HTMLInputElement).value).toBe('');
    });
  });

  it('최근 공지 목록을 우선순위 배지와 함께 렌더링한다', async () => {
    renderOverview();
    expect(await screen.findByText('대회 시작')).toBeInTheDocument();
    // 최근 공지 목록으로 스코프 (우선순위 셀렉트 옵션의 '긴급'과 구분)
    const list = screen.getByRole('list', { name: '공지' });
    // urgent 우선순위 배지 (admin.priorityUrgent)
    expect(within(list).getByText('긴급')).toBeInTheDocument();
    expect(within(list).getByText('오늘 10시에 시작합니다')).toBeInTheDocument();
  });
});