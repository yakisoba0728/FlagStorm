/**
 * AdminSystemTab 컴포넌트 테스트 — 백업 생성(POST /backup), 복원 확인
 * 다이얼로그(POST /restore), 이벤트 JSON 가져오기(POST /import) 흐름을
 * fetch 스텁으로 검증한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { AdminSystemTab } from './AdminSystemTab';

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderTab() {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = (init as RequestInit | undefined)?.method;
    if (u.includes('/backups')) {
      return jsonResponse(200, {
        snapshots: [{ id: 'b1', createdAt: '2026-12-01T00:00:00Z', label: 'auto' }],
      });
    }
    if (u.includes('/backup') && method === 'POST') {
      return jsonResponse(201, { snapshot: { id: 'b2', createdAt: '2026-12-02T00:00:00Z' } });
    }
    if (u.includes('/restore')) return jsonResponse(200, {});
    if (u.includes('/import')) {
      return jsonResponse(200, { imported: 3, skipped: 1, upserted: 2 });
    }
    if (u.includes('/phases')) return jsonResponse(200, { phases: [] });
    if (u.includes('/events/')) {
      return jsonResponse(200, {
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
      });
    }
    return jsonResponse(200, {});
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <AdminSystemTab slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

function findCall(
  fetchMock: ReturnType<typeof vi.fn>,
  urlPart: string,
  method?: string,
): [string, RequestInit | undefined] | undefined {
  return fetchMock.mock.calls.find(
    ([url, init]) =>
      String(url).includes(urlPart) &&
      (method === undefined || (init as RequestInit | undefined)?.method === method),
  ) as [string, RequestInit | undefined] | undefined;
}

describe('AdminSystemTab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('백업 스냅샷 목록과 백업/가져오기/페이즈/규칙 섹션을 렌더링한다', async () => {
    renderTab();
    expect(await screen.findByText('auto')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '백업 생성' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '이벤트 JSON 가져오기' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '페이즈' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '채점 규칙' })).toBeInTheDocument();
  });

  it('백업 생성 버튼이 POST /backup를 호출한다', async () => {
    const { fetchMock } = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: '백업 생성' }));
    await waitFor(() => {
      expect(findCall(fetchMock, '/backup', 'POST')).toBeDefined();
    });
  });

  it('복원은 확인 다이얼로그를 거쳐 POST /restore를 호출한다', async () => {
    const { fetchMock } = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /"auto" 스냅샷 복원/ }));
    // 확인 다이얼로그 — 파괴적 뮤테이션 경고
    expect(
      await screen.findByText(
        '현재 이벤트 데이터가 선택한 스냅샷으로 덮어쓰여집니다. 계속할까요?',
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '복원 확인' }));
    await waitFor(() => {
      const call = findCall(fetchMock, '/restore', 'POST');
      expect(call).toBeDefined();
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({ snapshotId: 'b1' });
    });
  });

  it('이벤트 JSON 가져오기 제출 시 POST /import를 호출하고 결과 카운트를 표시한다', async () => {
    const { fetchMock } = renderTab();
    const textarea = await screen.findByLabelText('JSON 붙여넣기');
    fireEvent.change(textarea, {
      target: { value: JSON.stringify({ name: 'Imported Event', challenges: [] }) },
    });
    fireEvent.click(screen.getByRole('button', { name: '가져오기' }));
    await waitFor(() => {
      const call = findCall(fetchMock, '/import', 'POST');
      expect(call).toBeDefined();
      const body = JSON.parse(String(call?.[1]?.body));
      expect(body.json).toMatchObject({ name: 'Imported Event' });
    });
    // 결과 카운트 표시 (임포트 성공 후에도 카운트 유지)
    expect(await screen.findByText('추가됨')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText('갱신됨')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
  });
});