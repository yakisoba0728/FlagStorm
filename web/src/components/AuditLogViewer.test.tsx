/**
 * AuditLogViewer 컴포넌트 테스트.
 * fetch 스텁으로 감사 로그(GET /audit) 응답을 제어하고, 렌더링/필터/페이지네이션
 * 흐름을 검증한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditEntry } from '../api/adminClient';
import { I18nProvider } from '../i18n';
import { AuditLogViewer } from './AuditLogViewer';

const ENTRY: AuditEntry = {
  id: 'a1',
  createdAt: '2026-12-01T10:00:00Z',
  actor: 'admin',
  action: 'status_change',
  entityType: 'event',
  entityId: 'e1',
  before: { status: 'draft' },
  after: { status: 'published' },
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderComponent(total = 25) {
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    jsonResponse(200, { entries: [ENTRY], total }),
  );
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <AuditLogViewer slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('AuditLogViewer', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('감사 로그 항목과 총 건수를 렌더링한다', async () => {
    renderComponent();
    expect(await screen.findByRole('heading', { name: '감사 로그' })).toBeInTheDocument();
    // 테이블은 쿼리 성공 후 렌더링 — 총 건수를 먼저 대기
    expect(await screen.findByText('총 25건')).toBeInTheDocument();
    expect(screen.getByText('status_change')).toBeInTheDocument();
    expect(screen.getByText('admin')).toBeInTheDocument();
  });

  it('다음 페이지 버튼이 offset을 증가시켜 재조회한다', async () => {
    const { fetchMock } = renderComponent();
    await screen.findByText('총 25건');
    fireEvent.click(screen.getByRole('button', { name: '다음' }));
    await waitFor(() => {
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.some((u) => u.includes('offset=20'))).toBe(true);
    });
  });

  it('필터 적용 시 actor 쿼리로 재조회한다', async () => {
    const { fetchMock } = renderComponent();
    await screen.findByText('총 25건');
    fireEvent.change(screen.getByLabelText('실행자'), { target: { value: 'organizer' } });
    fireEvent.click(screen.getByRole('button', { name: '필터 적용' }));
    await waitFor(() => {
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.some((u) => u.includes('actor=organizer'))).toBe(true);
    });
  });
});