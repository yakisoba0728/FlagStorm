/**
 * PhaseEditor 컴포넌트 테스트 (M4 T8).
 * fetch 스텁으로 phasesApi.listPhases/replacePhases 응답을 제어하고,
 * 렌더링/추가/저장 흐름을 검증한다. 'phase.*' 키는 ko.ts/en.ts에 등록
 * 완료 — 원시 키 폴백 대신 실제 한국어 문구를 단정한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Phase } from '@flagstorm/shared';
import { I18nProvider } from '../i18n';
import { PhaseEditor } from './PhaseEditor';

const PHASE_A: Phase = {
  id: 'p-a',
  eventId: 'e1',
  slug: 'qualifier',
  name: '예선',
  mode: 'jeopardy',
  order: 1,
  config: { scoring: { weight: 40 }, qualifier: { advanceTopN: 10 } },
  status: 'upcoming',
  scheduledStartAt: null,
  scheduledEndAt: null,
  startedAt: null,
  endedAt: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

const EVENT = {
  id: 'e1',
  slug: 'demo-ctf',
  name: 'Demo CTF',
  description: null,
  status: 'draft',
  modes: ['hybrid'],
  config: {
    teamPlay: 'team',
    hybrid: { aggregateStrategy: 'weighted', autoAdvance: true },
    rateLimits: { submissionsPerMinPerTeam: 60 },
  },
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

function renderEditor(phases: Phase[] = [PHASE_A]) {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (init?.method === 'PUT' && u.endsWith('/phases')) {
      return jsonResponse(200, { phases });
    }
    if (u.endsWith('/phases')) {
      return jsonResponse(200, { phases });
    }
    if (u.includes('/events/')) {
      return jsonResponse(200, EVENT);
    }
    return jsonResponse(404, { message: 'not found' });
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider userLocale="ko">
        <PhaseEditor slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('PhaseEditor', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('서버 페이즈 목록을 행으로 렌더링한다', async () => {
    renderEditor([PHASE_A]);
    // 헤딩 + 로드된 페이즈 이름
    expect(await screen.findByText('페이즈')).toBeInTheDocument();
    expect(await screen.findByDisplayValue('예선')).toBeInTheDocument();
    expect(screen.getByDisplayValue('qualifier')).toBeInTheDocument();
    // 상태 배지 (upcoming)
    expect(screen.getByText('예정됨')).toBeInTheDocument();
  });

  it('빈 목록에서 페이즈 추가 시 새 행이 늘어난다', async () => {
    renderEditor([]);
    expect(await screen.findByText('아직 페이즈가 없습니다. 첫 페이즈를 추가해 보세요')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '+ 페이즈 추가' }));
    expect(await screen.findByText('페이즈 1')).toBeInTheDocument();
    // 신규 행의 기본 모드 셀렉트 (옵션 라벨 = phase.modeJeopardy)
    expect(screen.getByDisplayValue('Jeopardy')).toBeInTheDocument();
  });

  it('저장 시 PUT /phases로 전체 목록을 교체한다', async () => {
    const { fetchMock } = renderEditor([PHASE_A]);
    await screen.findByDisplayValue('예선');
    // common.save는 ko.ts에 존재 — 버튼 라벨은 '저장'
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith('/phases') && (init as RequestInit)?.method === 'PUT',
      );
      expect(put).toBeDefined();
      const body = JSON.parse(
        String((put![1] as RequestInit)?.body),
      ) as { phases: Array<{ slug: string; config: Record<string, unknown> }> };
      expect(body.phases).toHaveLength(1);
      expect(body.phases[0]!.slug).toBe('qualifier');
      expect(body.phases[0]!.config.scoring).toMatchObject({ weight: 40 });
    });
    // 저장 성공 메시지
    expect(await screen.findByText('페이즈가 저장되었습니다')).toBeInTheDocument();
  });

  it('저장 오류 시 에러 메시지를 표시한다', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'PUT') {
          return jsonResponse(409, { message: 'Phases can only be replaced while draft' });
        }
        if (u.endsWith('/phases')) return jsonResponse(200, { phases: [PHASE_A] });
        return jsonResponse(200, EVENT);
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider userLocale="ko">
          <PhaseEditor slug="demo-ctf" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue('예선');
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(
      await screen.findByText(/Phases can only be replaced/),
    ).toBeInTheDocument();
  });
});