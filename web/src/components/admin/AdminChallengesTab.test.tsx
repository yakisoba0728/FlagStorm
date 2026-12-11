/**
 * AdminChallengesTab 컴포넌트 테스트 — 문제 테이블 렌더링, 생성(다이얼로그
 * 폼 POST), 삭제(확인 다이얼로그 DELETE), 대량 가져오기(POST import) 흐름을
 * fetch 스텁으로 검증한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Challenge } from '@flagstorm/shared';
import { I18nProvider } from '../../i18n';
import { AdminChallengesTab } from './AdminChallengesTab';

const CHALLENGE: Challenge = {
  id: 'c1',
  eventId: 'e1',
  slug: 'easy-web',
  title: 'Easy Web',
  description: 'A simple web challenge',
  category: 'web',
  points: 100,
  status: 'published',
  sortOrder: 1,
  config: {
    flag: { type: 'static', value: 'FLAG{easy}' },
    hints: [],
    decay: { type: 'none' },
  },
  createdBy: 'u1',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  solveCount: 7,
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderTab(challenges: Challenge[] = [CHALLENGE]) {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = (init as RequestInit | undefined)?.method;
    if (u.includes('/challenges/import')) {
      return jsonResponse(200, { imported: 2, skipped: 0, upserted: 1 });
    }
    if (u.includes('/challenges')) {
      // 생성 POST — 응답 본문으로 새 문제 반환
      if (method === 'POST') return jsonResponse(201, CHALLENGE);
      return jsonResponse(200, { challenges });
    }
    return jsonResponse(200, {});
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <AdminChallengesTab slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

function findCall(
  fetchMock: ReturnType<typeof vi.fn>,
  urlPart: string,
  method: string,
): [string, RequestInit | undefined] | undefined {
  return fetchMock.mock.calls.find(
    ([url, init]) =>
      String(url).includes(urlPart) && (init as RequestInit | undefined)?.method === method,
  ) as [string, RequestInit | undefined] | undefined;
}

describe('AdminChallengesTab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('문제 테이블을 제목/슬러그/카테고리/배점/상태와 함께 렌더링한다', async () => {
    renderTab();
    expect(await screen.findByText('Easy Web')).toBeInTheDocument();
    expect(screen.getByText('easy-web')).toBeInTheDocument();
    expect(screen.getByText('web')).toBeInTheDocument();
    expect(screen.getByText('100')).toBeInTheDocument();
    // 공개 상태 배지 (admin.challengeStatusPublished)
    expect(screen.getByText('공개 (참가자에게 노출)')).toBeInTheDocument();
    // 카운트 (admin.challengeCount)
    expect(screen.getByText('문제 1개')).toBeInTheDocument();
  });

  it('문제가 없으면 빈 상태와 새 문제 버튼을 표시한다', async () => {
    renderTab([]);
    expect(
      await screen.findByText('아직 문제가 없습니다. 첫 문제를 추가해 보세요'),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /새 문제/ }).length).toBeGreaterThan(0);
  });

  it('새 문제 다이얼로그에서 폼을 제출하면 POST /challenges를 호출한다', async () => {
    const { fetchMock } = renderTab([]);
    fireEvent.click(screen.getAllByRole('button', { name: /새 문제/ })[0]);
    // 다이얼로그 내 폼 (aria-label = admin.newChallenge)
    const form = await screen.findByRole('form', { name: '새 문제' });
    expect(form).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('제목'), { target: { value: 'Crypto 101' } });
    fireEvent.change(screen.getByLabelText('슬러그'), { target: { value: 'crypto-101' } });
    fireEvent.click(screen.getByRole('button', { name: '문제 생성' }));
    await waitFor(() => {
      const call = findCall(fetchMock, '/challenges', 'POST');
      expect(call).toBeDefined();
      const body = JSON.parse(String(call?.[1]?.body));
      expect(body.title).toBe('Crypto 101');
      expect(body.slug).toBe('crypto-101');
      expect(body.status).toBe('published');
    });
  });

  it('삭제는 확인 다이얼로그를 거쳐 DELETE /challenges/:id를 호출한다', async () => {
    const { fetchMock } = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: '문제 삭제 Easy Web' }));
    // 확인 다이얼로그 (파괴적 뮤테이션 확인)
    expect(
      await screen.findByText('"Easy Web" 문제를 삭제할까요? 이 작업은 되돌릴 수 없습니다.'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    await waitFor(() => {
      expect(findCall(fetchMock, '/challenges/c1', 'DELETE')).toBeDefined();
    });
  });

  it('대량 가져오기 다이얼로그에서 CSV를 제출하면 POST /challenges/import를 호출한다', async () => {
    const { fetchMock } = renderTab();
    fireEvent.click(screen.getByRole('button', { name: /대량 가져오기/ }));
    const textarea = await screen.findByLabelText('데이터 붙여넣기');
    fireEvent.change(textarea, {
      target: { value: 'title,category,points\nCSV One,misc,200\nCSV Two,crypto,300' },
    });
    fireEvent.click(screen.getByRole('button', { name: '가져오기' }));
    await waitFor(() => {
      const call = findCall(fetchMock, '/challenges/import', 'POST');
      expect(call).toBeDefined();
      const body = JSON.parse(String(call?.[1]?.body));
      expect(body.challenges).toHaveLength(2);
      expect(body.challenges[0]).toMatchObject({ title: 'CSV One', category: 'misc', points: 200 });
    });
    // 결과 카운트 표시 (임포트 성공 후 다이얼로그는 닫히므로 카운트는 토스트로 전달)
    expect(await screen.findByText('Easy Web')).toBeInTheDocument();
  });
});