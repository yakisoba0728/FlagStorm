/**
 * EventImportPanel 컴포넌트 테스트.
 * fetch 스텁으로 이벤트 가져오기(POST /import) 응답을 제어하고, JSON 붙여넣기
 * 제출/검증 흐름을 검증한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { EventImportPanel } from './EventImportPanel';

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
    if (u.endsWith('/import') && method === 'POST') {
      // 백엔드 실제 형태: upserted는 배열 (클라이언트가 카운트로 정규화)
      return jsonResponse(200, {
        imported: 2,
        skipped: 1,
        upserted: [
          { slug: 'alpha', action: 'created' },
          { slug: 'beta', action: 'updated' },
        ],
      });
    }
    return jsonResponse(404, { message: 'not found' });
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <EventImportPanel slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('EventImportPanel', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('유효한 JSON 제출 시 import를 호출하고 결과 카운트를 표시한다', async () => {
    const { fetchMock } = renderComponent();
    expect(await screen.findByRole('heading', { name: '이벤트 JSON 가져오기' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('JSON 붙여넣기'), {
      target: { value: '{"name":"Demo","challenges":[]}' },
    });
    fireEvent.click(screen.getByRole('button', { name: '가져오기' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith('/import') && (init as RequestInit)?.method === 'POST',
      );
      expect(call).toBeDefined();
      const body = JSON.parse(String((call![1] as RequestInit)?.body)) as { json: unknown };
      expect(body).toEqual({ json: { name: 'Demo', challenges: [] } });
    });
    expect(await screen.findByText('가져오기가 완료되었습니다')).toBeInTheDocument();
    // upserted 배열(2개)이 카운트 2로 정규화되어 표시된다
    // (라벨은 텍스트 노드, 카운트는 <strong> — 전체 textContent로 단정)
    expect(screen.getByText(/추가됨/)).toHaveTextContent('추가됨: 2');
    expect(screen.getByText(/갱신됨/)).toHaveTextContent('갱신됨: 2');
    expect(screen.getByText(/건너뜀/)).toHaveTextContent('건너뜀: 1');
  });

  it('유효하지 않은 JSON이면 에러 메시지를 표시한다', async () => {
    renderComponent();
    await screen.findByRole('heading', { name: '이벤트 JSON 가져오기' });
    fireEvent.change(screen.getByLabelText('JSON 붙여넣기'), {
      target: { value: '{invalid json' },
    });
    fireEvent.click(screen.getByRole('button', { name: '가져오기' }));
    expect(await screen.findByText('유효한 JSON이 아닙니다')).toBeInTheDocument();
  });
});