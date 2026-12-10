/**
 * StatsDashboard 컴포넌트 테스트.
 * fetch 스텁으로 통계(GET /stats) 응답을 제어하고, 세 가지 통계 위젯의
 * 렌더링을 검증한다.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StatsResponse } from '../api/adminClient';
import { I18nProvider } from '../i18n';
import { StatsDashboard } from './StatsDashboard';

const STATS: StatsResponse = {
  submissionIntensity: [
    { bucket: '10:00', count: 5 },
    { bucket: '11:00', count: 12 },
  ],
  solveRate: {
    overall: 0.6,
    byChallenge: [
      { challengeId: 'c1', title: 'Easy Crypto', attempts: 10, solves: 8, rate: 0.8 },
    ],
  },
  categoryDistribution: [{ category: 'Crypto', challengeCount: 3, solveCount: 2 }],
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderComponent() {
  const fetchMock = vi.fn(async () => jsonResponse(200, STATS));
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <StatsDashboard slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('StatsDashboard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('제출 강도/풀이율/카테고리 분포 위젯을 렌더링한다', async () => {
    renderComponent();
    expect(await screen.findByRole('heading', { name: '통계 대시보드' })).toBeInTheDocument();
    // 위젯은 쿼리 성공 후 렌더링 — 버킷을 먼저 대기
    expect(await screen.findByText('10:00')).toBeInTheDocument();
    // 제출 강도 (시간 버킷)
    expect(screen.getByText('11:00')).toBeInTheDocument();
    // 문제별 풀이율 (전체 60%는 헤딩 문장에 포함, 문제 80%는 테이블 셀)
    expect(screen.getByText(/전체 풀이율: 60%/)).toBeInTheDocument();
    expect(screen.getByText('80%')).toBeInTheDocument();
    expect(screen.getByText('Easy Crypto')).toBeInTheDocument();
    // 카테고리 분포
    expect(screen.getByText('Crypto')).toBeInTheDocument();
  });

  it('새로고침 버튼이 통계를 재조회한다', async () => {
    const { fetchMock } = renderComponent();
    // 통계 로딩 완료(버튼 활성화)를 대기
    expect(await screen.findByText('10:00')).toBeInTheDocument();
    const initialCalls = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '새로고침' }));
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThan(initialCalls);
    });
  });
});