/**
 * BackupRestorePanel 컴포넌트 테스트.
 * fetch 스텁으로 백업 목록(GET /backups), 생성(POST /backup), 복구(POST /restore)
 * 응답을 제어하고, 렌더링/생성/복구 흐름을 검증한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupSnapshot } from '../api/adminClient';
import { I18nProvider } from '../i18n';
import { BackupRestorePanel } from './BackupRestorePanel';

const SNAPSHOT: BackupSnapshot = {
  id: 'snap-1',
  createdAt: '2026-12-01T10:00:00Z',
  label: '백업 A',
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
    if (u.endsWith('/backups') && method === 'GET') {
      return jsonResponse(200, { snapshots: [SNAPSHOT] });
    }
    if (u.endsWith('/backup') && method === 'POST') {
      return jsonResponse(200, { snapshot: SNAPSHOT });
    }
    if (u.endsWith('/restore') && method === 'POST') {
      return jsonResponse(200, { restored: true });
    }
    return jsonResponse(404, { message: 'not found' });
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <BackupRestorePanel slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('BackupRestorePanel', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('스냅샷 목록을 렌더링한다', async () => {
    renderComponent();
    expect(await screen.findByRole('heading', { name: '백업 / 복구' })).toBeInTheDocument();
    expect(await screen.findByText('백업 A')).toBeInTheDocument();
  });

  it('백업 생성 시 POST /backup을 호출하고 성공 메시지를 표시한다', async () => {
    const { fetchMock } = renderComponent();
    await screen.findByText('백업 A');
    fireEvent.click(screen.getByRole('button', { name: '백업 생성' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith('/backup') && (init as RequestInit)?.method === 'POST',
      );
      expect(call).toBeDefined();
    });
    expect(await screen.findByText('백업 스냅샷이 생성되었습니다')).toBeInTheDocument();
  });

  it('복원은 인라인 확인 후 POST /restore를 호출한다', async () => {
    const { fetchMock } = renderComponent();
    await screen.findByText('백업 A');
    // 복원 버튼(aria-label: "백업 A" 스냅샷 복원) 클릭 → 인라인 확인
    fireEvent.click(screen.getByRole('button', { name: /스냅샷 복원/ }));
    expect(await screen.findByRole('button', { name: '복원 확인' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '복원 확인' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith('/restore') && (init as RequestInit)?.method === 'POST',
      );
      expect(call).toBeDefined();
      const body = JSON.parse(String((call![1] as RequestInit)?.body)) as { snapshotId: string };
      expect(body).toEqual({ snapshotId: 'snap-1' });
    });
    expect(await screen.findByText('스냅샷을 복원했습니다')).toBeInTheDocument();
  });
});