/**
 * AdminTeamsTab 컴포넌트 테스트 — 팀 테이블 렌더링과 수동 점수 조정
 * (POST /admin/adjust-score) 흐름을 fetch 스텁으로 검증한다.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Team } from '@flagstorm/shared';
import { I18nProvider } from '../../i18n';
import { AdminTeamsTab } from './AdminTeamsTab';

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
  createdAt: '2026-12-02T00:00:00Z',
  memberCount: 2,
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderTab(teams: Team[] = [TEAM_A, TEAM_B]) {
  const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/admin/adjust-score')) {
      return jsonResponse(200, { event: {}, teamBalance: 150 });
    }
    if (u.includes('/teams')) return jsonResponse(200, { teams });
    return jsonResponse(200, {});
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <AdminTeamsTab slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('AdminTeamsTab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('팀 테이블을 이름/조인 코드/멤버 수와 함께 렌더링한다', async () => {
    renderTab();
    // 팀 테이블로 스코프 (점수 조정 셀렉트 옵션의 팀명과 구분)
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Alpha')).toBeInTheDocument();
    expect(within(table).getByText('Beta')).toBeInTheDocument();
    expect(within(table).getByText('A1B2C3D4')).toBeInTheDocument();
    expect(within(table).getByText('3')).toBeInTheDocument();
  });

  it('팀이 없으면 빈 상태를 표시한다', async () => {
    renderTab([]);
    expect(await screen.findByText('아직 팀이 없습니다. 첫 팀을 만들어 보세요')).toBeInTheDocument();
  });

  it('점수 조정 제출 시 POST /admin/adjust-score를 올바른 본문으로 호출한다', async () => {
    const { fetchMock } = renderTab();
    // 팀 목록 쿼리 성공 후 셀렉트 옵션이 채워질 때까지 대기
    await screen.findByRole('option', { name: 'Alpha' });
    const teamSelect = screen.getByRole('combobox', { name: '팀' });
    fireEvent.change(teamSelect, { target: { value: 't-a' } });
    fireEvent.change(screen.getByLabelText('점수 (감점은 음수)'), {
      target: { value: '50' },
    });
    fireEvent.change(screen.getByLabelText('사유'), {
      target: { value: '보너스 지급' },
    });
    fireEvent.click(screen.getByRole('button', { name: '점수 조정' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes('/admin/adjust-score') &&
          (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String((call?.[1] as RequestInit).body))).toEqual({
        teamId: 't-a',
        points: 50,
        reason: '보너스 지급',
      });
    });
  });
});