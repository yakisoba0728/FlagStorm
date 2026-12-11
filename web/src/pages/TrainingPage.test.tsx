import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event } from '@flagstorm/shared';
import type {
  TrainingPath,
  TrainingProgressResponse,
} from '../api/trainingClient';
import { AuthProvider } from '../auth/AuthContext';
import { I18nProvider } from '../i18n';
import TrainingPage from './TrainingPage';

const EVENT: Event = {
  id: 'e1',
  slug: 'demo-ctf',
  name: 'Demo CTF 2026',
  description: null,
  status: 'live',
  modes: ['training'],
  config: {
    teamPlay: 'team',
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

const PLAYER = {
  id: 'u1',
  email: 'player@flagstorm.test',
  displayName: 'E2E Player',
  locale: 'ko' as const,
  role: 'player',
  createdAt: '2026-12-01T00:00:00Z',
};

const ORGANIZER = { ...PLAYER, role: 'organizer' as const };

const PATH: TrainingPath = {
  slug: 'web-basics',
  name: 'Web Basics',
  description: 'HTML/CSS/JS 기초',
  difficulty: 'beginner',
  challenges: [
    { challengeId: 'c1', order: 0, solutionReveal: { type: 'after_solve' } },
    {
      challengeId: 'c2',
      order: 1,
      solutionReveal: { type: 'after_attempts', threshold: 3 },
    },
  ],
};

const PROGRESS: TrainingProgressResponse = {
  rows: [
    {
      userId: 'u1',
      pathSlug: 'web-basics',
      challengeId: 'c1',
      status: 'solved',
      attempts: 2,
      xpAwarded: 100,
      revealedAt: null,
      updatedAt: '2026-12-10T00:00:00Z',
    },
    {
      userId: 'u1',
      pathSlug: 'web-basics',
      challengeId: 'c2',
      status: 'in_progress',
      attempts: 1,
      xpAwarded: 0,
      revealedAt: null,
      updatedAt: '2026-12-10T00:00:00Z',
    },
  ],
  xpTotal: 100,
  level: {
    level: 2,
    name: 'Intermediate',
    fromXp: 500,
    nextXp: 1000,
    progressPercent: 40,
  },
  badges: [],
};

const BADGES_RESPONSE = {
  badges: [
    {
      id: 'b1',
      slug: 'first-solve',
      name: 'First Solve',
      description: '첫 문제 해결',
      icon: '🥇',
      category: 'solve',
      criteria: {},
      eventId: null,
    },
  ],
  earned: [],
};

function advanceResponse(newBadges: unknown[] = []) {
  return {
    row: {
      userId: 'u1',
      pathSlug: 'web-basics',
      challengeId: 'c2',
      status: 'solved',
      attempts: 2,
      xpAwarded: 150,
      revealedAt: null,
      updatedAt: '2026-12-10T00:00:00Z',
    },
    xpTotal: 250,
    level: {
      level: 2,
      name: 'Intermediate',
      fromXp: 500,
      nextXp: 1000,
      progressPercent: 55,
    },
    newBadges,
    badges: [],
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === null ? '' : JSON.stringify(body)),
  } as Response;
}

function textResponse(text: string): Response {
  return { ok: true, status: 200, text: async () => text } as Response;
}

function stubFetch(
  handler: (url: string, init?: RequestInit) => Response | undefined,
) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = handler(String(input), init);
    return (
      res ??
      jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } })
    );
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

function baseHandler(user = PLAYER) {
  return (url: string, init?: RequestInit): Response | undefined => {
    if (url === '/api/auth/me') return jsonResponse(200, { user });
    if (url === '/api/events/demo-ctf') return jsonResponse(200, EVENT);
    if (url === '/api/events/demo-ctf/training/paths') {
      return jsonResponse(200, { paths: [PATH] });
    }
    if (url === '/api/training/progress') {
      return jsonResponse(200, PROGRESS);
    }
    if (url === '/api/training/progress/web-basics/advance') {
      return jsonResponse(200, advanceResponse());
    }
    if (url === '/api/training/badges') {
      return jsonResponse(200, BADGES_RESPONSE);
    }
    return undefined;
  };
}

function renderPage(initialEntry = '/events/demo-ctf/training') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <I18nProvider userLocale="ko">
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route path="/events/:slug/training" element={<TrainingPage />} />
            </Routes>
          </MemoryRouter>
          <Toaster />
        </I18nProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe('TrainingPage', () => {
  beforeEach(() => {
    // jsdom은 Blob URL을 미구현 — 내보내기 다운로드 스텁
    URL.createObjectURL = vi.fn(() => 'blob:mock');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('레벨 카드/학습 경로 카드/배지를 렌더한다 (로그인 상태)', async () => {
    stubFetch(baseHandler());
    renderPage();
    expect(
      await screen.findByRole('heading', { name: /Training/, level: 1 }),
    ).toBeInTheDocument();
    // 레벨 카드 — XP 파생 메타 (FR-T5)
    expect(await screen.findByTestId('training-level-card')).toBeInTheDocument();
    expect(screen.getByTestId('training-level-name')).toHaveTextContent('중급자');
    expect(screen.getByText('레벨 2')).toBeInTheDocument();
    expect(screen.getByText('총 XP 100')).toBeInTheDocument();
    expect(screen.getByTestId('training-level-progress')).toHaveAttribute(
      'aria-valuenow',
      '40',
    );
    expect(screen.getByTestId('training-next-level')).toHaveTextContent(
      '다음 레벨까지 1000XP (40%)',
    );
    // 학습 경로 카드 — 진행률 1/2 (c1 솔브), 난이도 배지
    expect(screen.getByTestId('training-path-web-basics')).toBeInTheDocument();
    expect(
      screen.getByTestId('training-path-difficulty-beginner'),
    ).toHaveTextContent('초보자');
    expect(screen.getByTestId('training-path-progress')).toHaveAttribute(
      'aria-valuenow',
      '50',
    );
    expect(screen.getByTestId('training-path-stats')).toHaveTextContent('1/2 문제');
    // 배지 — 미획득 상태
    expect(screen.getByTestId('badge-first-solve')).toHaveAttribute(
      'data-earned',
      'false',
    );
  });

  it('빈 경로 — 빈 상태를 표시한다', async () => {
    stubFetch((url) => {
      if (url === '/api/auth/me') return jsonResponse(200, { user: PLAYER });
      if (url === '/api/events/demo-ctf') return jsonResponse(200, EVENT);
      if (url === '/api/events/demo-ctf/training/paths') {
        return jsonResponse(200, { paths: [] });
      }
      if (url === '/api/training/badges') {
        return jsonResponse(200, { badges: [], earned: [] });
      }
      return undefined;
    });
    renderPage();
    expect(await screen.findByText('아직 학습 경로가 없습니다')).toBeInTheDocument();
    expect(screen.getByText('아직 배지가 없습니다')).toBeInTheDocument();
  });

  it('진행 액션 — 솔브 클릭 시 POST advance + 성공 토스트', async () => {
    const mock = stubFetch(baseHandler());
    renderPage();
    fireEvent.click(
      await screen.findByTestId('training-advance-solve-c2'),
    );

    expect(
      await screen.findByText('경로 "Web Basics" 진행률 갱신 — 솔브 (총 XP 250)'),
    ).toBeInTheDocument();
    const post = mock.mock.calls.find(
      ([url, init]) =>
        String(url) === '/api/training/progress/web-basics/advance' &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toMatchObject({
      challengeId: 'c2',
      outcome: 'solve',
      eventSlug: 'demo-ctf',
    });
  });

  it('신규 배지 부여 — 배지 획득 토스트를 표시한다', async () => {
    stubFetch((url, init) => {
      const base = baseHandler()(url, init);
      if (
        url === '/api/training/progress/web-basics/advance' &&
        base !== undefined
      ) {
        return jsonResponse(200, advanceResponse([BADGES_RESPONSE.badges[0]]));
      }
      return base;
    });
    renderPage();
    fireEvent.click(
      await screen.findByTestId('training-advance-attempt-c1'),
    );
    expect(
      await screen.findByText('배지 1개 획득! (총 XP 250)'),
    ).toBeInTheDocument();
  });

  it('organizer — 진행 내보내기 버튼과 CSV 다운로드', async () => {
    const mock = stubFetch((url) => {
      const base = baseHandler(ORGANIZER)(url);
      if (url === '/api/training/export?format=csv') {
        return textResponse('challenge,xp\nc1,100');
      }
      return base;
    });
    renderPage();
    fireEvent.click(await screen.findByTestId('training-export-csv'));

    expect(
      await screen.findByText('진행 데이터를 csv 형식으로 내보냈습니다'),
    ).toBeInTheDocument();
    expect(
      mock.mock.calls.find(([url]) => String(url) === '/api/training/export?format=csv'),
    ).toBeDefined();
    expect(URL.createObjectURL).toHaveBeenCalled();
  });

  it('미로그인 — 진행 액션/내보내기 없이 카탈로그만 표시한다', async () => {
    stubFetch((url) => {
      if (url === '/api/auth/me') {
        return jsonResponse(401, {
          error: { code: 'unauthorized', message: 'Unauthorized' },
        });
      }
      if (url === '/api/events/demo-ctf') return jsonResponse(200, EVENT);
      if (url === '/api/events/demo-ctf/training/paths') {
        return jsonResponse(200, { paths: [PATH] });
      }
      if (url === '/api/training/badges') {
        return jsonResponse(200, BADGES_RESPONSE);
      }
      return undefined;
    });
    renderPage();
    expect(await screen.findByTestId('training-path-web-basics')).toBeInTheDocument();
    expect(screen.queryByTestId('training-advance-solve-c1')).toBeNull();
    expect(screen.queryByTestId('training-export-csv')).toBeNull();
    // 레벨 카드 — 미로그인이라 진행률 미표시
    expect(screen.queryByTestId('training-level-card')).toBeNull();
  });
});