/**
 * ScoreAdjuster 컴포넌트 테스트.
 * fetch 스텁으로 팀 목록(GET /teams)과 점수 조정(POST /admin/adjust-score)
 * 응답을 제어하고, 렌더링/제출 흐름을 검증한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event, Team } from '@flagstorm/shared';
import { I18nProvider } from '../i18n';
import { ScoreAdjuster } from './ScoreAdjuster';

const TEAM_A: Team = {
  id: 't-a',
  eventId: 'e1',
  slug: 'alpha',
  name: 'Alpha',
  joinCode: 'A1B2C3D4',
  createdBy: 'u1',
  createdAt: '2026-12-01T00:00:00Z',
  memberCount: 3,
};

const TEAM_B: Team = {
  id: 't-b',
  eventId: 'e1',
  slug: 'beta',
  name: 'Beta',
  joinCode: 'E5F6G7H8',
  createdBy: 'u2',
  createdAt: '2026-12-01T00:00:00Z',
  memberCount: 2,
};

const EVENT: Event = {
  id: 'e1',
  slug: 'demo-ctf',
  name: 'Demo CTF',
  description: null,
  status: 'live',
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
    if (u.includes('/teams') && method === 'GET') {
      return jsonResponse(200, { teams: [TEAM_A, TEAM_B] });
    }
    if (u.includes('/admin/adjust-score') && method === 'POST') {
      return jsonResponse(200, { event: EVENT, teamBalance: 150 });
    }
    return jsonResponse(404, { message: 'not found' });
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <ScoreAdjuster slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('ScoreAdjuster', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('팀 목록을 셀렉트 옵션으로 렌더링한다', async () => {
    renderComponent();
    expect(await screen.findByRole('heading', { name: '점수 조정' })).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: 'Alpha' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Beta' })).toBeInTheDocument();
  });

  it('제출 시 adjust-score를 올바른 본문으로 호출하고 성공 메시지를 표시한다', async () => {
    const { fetchMock } = renderComponent();
    await screen.findByRole('option', { name: 'Alpha' });

    fireEvent.change(screen.getByLabelText('팀'), { target: { value: 't-a' } });
    fireEvent.change(screen.getByLabelText('점수 (감점은 음수)'), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText('사유'), { target: { value: '보너스' } });
    fireEvent.click(screen.getByRole('button', { name: '점수 조정' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes('/admin/adjust-score') &&
          (init as RequestInit)?.method === 'POST',
      );
      expect(call).toBeDefined();
      const body = JSON.parse(String((call![1] as RequestInit)?.body)) as {
        teamId: string;
        points: number;
        reason: string;
      };
      expect(body).toMatchObject({ teamId: 't-a', points: 50, reason: '보너스' });
    });
    expect(await screen.findByText(/점수가 조정되었습니다/)).toBeInTheDocument();
  });

  it('서버 오류 시 에러 메시지를 표시한다', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/teams') && method === 'GET') {
          return jsonResponse(200, { teams: [TEAM_A] });
        }
        if (u.includes('/admin/adjust-score')) {
          return jsonResponse(400, { message: 'Invalid points' });
        }
        return jsonResponse(404, { message: 'not found' });
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider userLocale="ko">
          <ScoreAdjuster slug="demo-ctf" />
        </I18nProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole('option', { name: 'Alpha' });
    fireEvent.change(screen.getByLabelText('팀'), { target: { value: 't-a' } });
    fireEvent.change(screen.getByLabelText('점수 (감점은 음수)'), { target: { value: '-20' } });
    fireEvent.change(screen.getByLabelText('사유'), { target: { value: '페널티' } });
    fireEvent.click(screen.getByRole('button', { name: '점수 조정' }));

    expect(await screen.findByText('Invalid points')).toBeInTheDocument();
  });
});