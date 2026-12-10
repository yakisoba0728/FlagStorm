/**
 * BulkChallengeImport 컴포넌트 테스트.
 * fetch 스텁으로 문제 대량 가져오기(POST /challenges/import) 응답을 제어하고,
 * CSV/JSON 파싱 + 제출 흐름을 검증한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { BulkChallengeImport } from './BulkChallengeImport';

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
    if (u.endsWith('/challenges/import') && method === 'POST') {
      return jsonResponse(200, { imported: 2, skipped: 0, upserted: 1 });
    }
    return jsonResponse(404, { message: 'not found' });
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <BulkChallengeImport slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('BulkChallengeImport', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('CSV를 문제 배열로 파싱해 가져오기를 호출한다', async () => {
    const { fetchMock } = renderComponent();
    expect(
      await screen.findByRole('heading', { name: '문제 대량 가져오기' }),
    ).toBeInTheDocument();

    const csv = 'title,category,points,status\nEasy Web,web,100,published\nHard Pwn,pwn,300,draft';
    fireEvent.change(screen.getByLabelText('데이터 붙여넣기'), { target: { value: csv } });
    fireEvent.click(screen.getByRole('button', { name: '가져오기' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith('/challenges/import') &&
          (init as RequestInit)?.method === 'POST',
      );
      expect(call).toBeDefined();
      const body = JSON.parse(String((call![1] as RequestInit)?.body)) as {
        challenges: Array<Record<string, unknown>>;
      };
      expect(body.challenges).toHaveLength(2);
      expect(body.challenges[0]).toMatchObject({
        title: 'Easy Web',
        category: 'web',
        points: 100,
        status: 'published',
      });
      expect(body.challenges[1]).toMatchObject({ title: 'Hard Pwn', points: 300 });
    });
    expect(await screen.findByText('가져오기가 완료되었습니다')).toBeInTheDocument();
  });

  it('JSON 배열을 그대로 문제 배열로 전송한다', async () => {
    const { fetchMock } = renderComponent();
    await screen.findByRole('heading', { name: '문제 대량 가져오기' });
    const json = '[{"title":"JSON Challenge","category":"misc","points":50}]';
    fireEvent.change(screen.getByLabelText('데이터 붙여넣기'), { target: { value: json } });
    fireEvent.click(screen.getByRole('button', { name: '가져오기' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith('/challenges/import') &&
          (init as RequestInit)?.method === 'POST',
      );
      expect(call).toBeDefined();
      const body = JSON.parse(String((call![1] as RequestInit)?.body)) as {
        challenges: Array<Record<string, unknown>>;
      };
      expect(body.challenges).toHaveLength(1);
      expect(body.challenges[0]).toMatchObject({ title: 'JSON Challenge', category: 'misc' });
    });
  });

  it('유효하지 않은 데이터면 에러 메시지를 표시한다', async () => {
    renderComponent();
    await screen.findByRole('heading', { name: '문제 대량 가져오기' });
    fireEvent.change(screen.getByLabelText('데이터 붙여넣기'), {
      target: { value: '{invalid json' },
    });
    fireEvent.click(screen.getByRole('button', { name: '가져오기' }));
    expect(
      await screen.findByText('유효한 CSV/JSON이 아니거나 가져올 문제가 없습니다'),
    ).toBeInTheDocument();
  });
});