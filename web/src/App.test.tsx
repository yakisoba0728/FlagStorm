import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event } from '@flagstorm/shared';
import { AuthProvider } from './auth/AuthContext';
import { I18nProvider } from './i18n';
import { AppRoutes } from './App';

const EVENT: Event = {
  id: 'e1',
  slug: 'demo-ctf',
  name: 'Demo CTF 2026',
  description: null,
  status: 'live',
  modes: ['jeopardy', 'koth'],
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

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

/** 실제 네트워크 연결 없이 훅 동작만 보장하는 WebSocket 스텁 */
class NoopWebSocket {
  readyState = 1;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;

  constructor(public url: string) {}

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }
}

function renderApp(initialEntry = '/') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <I18nProvider userLocale="ko">
          <MemoryRouter initialEntries={[initialEntry]}>
            <AppRoutes />
          </MemoryRouter>
        </I18nProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe('App routing smoke', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
      }
      if (url === '/api/events') {
        // 서버 계약: {events:[...]} 래핑
        return jsonResponse(200, { events: [EVENT] });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', NoopWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('홈 라우트가 대회 목록을 렌더한다', async () => {
    renderApp('/');
    expect(await screen.findByRole('heading', { name: '대회', level: 1 })).toBeInTheDocument();
    expect(await screen.findByText('Demo CTF 2026')).toBeInTheDocument();
    expect(screen.getByText('진행 중')).toBeInTheDocument();
    // 모드 칩
    expect(screen.getByText('Jeopardy')).toBeInTheDocument();
    expect(screen.getByText('King of the Hill')).toBeInTheDocument();
  });

  it('로그인 라우트가 로그인 폼을 렌더한다', async () => {
    renderApp('/login');
    expect(await screen.findByRole('heading', { name: '로그인', level: 1 })).toBeInTheDocument();
    expect(screen.getByLabelText('이메일')).toBeInTheDocument();
    expect(screen.getByLabelText('비밀번호')).toBeInTheDocument();
  });

  it('회원가입 라우트가 가입 폼을 렌더한다', async () => {
    renderApp('/register');
    expect(
      await screen.findByRole('heading', { name: '회원가입', level: 1 }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('표시 이름')).toBeInTheDocument();
  });

  it('대회 보드 라우트가 문제 보드를 렌더한다 (문제 API Mock)', async () => {
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
      }
      if (url === '/api/events/demo-ctf') return jsonResponse(200, EVENT);
      if (url === '/api/events/demo-ctf/challenges') {
        // 서버 계약: {challenges:[...]} 래핑
        return jsonResponse(200, {
          challenges: [
          {
            id: 'c1',
            eventId: 'e1',
            slug: 'easy-pwn',
            title: 'Easy Pwn',
            description: 'Warmup pwn',
            category: 'pwn',
            points: 200,
            status: 'published',
            sortOrder: 0,
            config: { flag: { type: 'static', value: 'FLAG{x}' }, hints: [] },
            createdBy: 'u1',
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            solveCount: 2,
            myStatus: 'unsolved',
          },
          ],
        });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/events/demo-ctf');
    expect(
      await screen.findByRole('heading', { name: 'Demo CTF 2026', level: 1 }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Easy Pwn')).toBeInTheDocument();
    expect(screen.getByText('미해결')).toBeInTheDocument();
    expect(screen.getByText('2팀이 해결')).toBeInTheDocument();
  });

  it('리더보드 라우트가 리더보드를 렌더한다', async () => {
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
      }
      if (url === '/api/events/demo-ctf') return jsonResponse(200, EVENT);
      if (url === '/api/events/demo-ctf/leaderboard') {
        return jsonResponse(200, {
          eventId: 'e1',
          updatedAt: '2026-12-10T00:00:00Z',
          entries: [
            {
              rank: 1,
              teamId: 't1',
              teamSlug: 'red',
              teamName: 'Red Team',
              total: 300,
              breakdown: { jeopardy: 300, attack: 0, defense: 0, koth: 0, bonus: 0, penalty: 0 },
            },
          ],
          myTeam: null,
        });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/events/demo-ctf/leaderboard');
    expect(await screen.findByRole('heading', { name: /리더보드/ })).toBeInTheDocument();
    // 새 리더보드는 데스크톱 테이블 + 모바일 카드 폴백 이중 렌더 —
    // 팀명은 두 뷰에 모두 나타난다
    expect((await screen.findAllByText('Red Team')).length).toBeGreaterThan(0);
  });

  it('관전 라우트가 공개 리더보드 + 실시간 피드를 렌더한다 (비로그인 접근)', async () => {
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        // 관전 화면은 비로그인(401) 상태에서도 동작해야 한다
        return jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
      }
      if (url === '/api/events/demo-ctf') return jsonResponse(200, EVENT);
      if (url === '/api/events/demo-ctf/leaderboard') {
        return jsonResponse(200, {
          eventId: 'e1',
          updatedAt: '2026-12-10T00:00:00Z',
          entries: [
            {
              rank: 1,
              teamId: 't1',
              teamSlug: 'red',
              teamName: 'Red Team',
              total: 100,
              breakdown: { jeopardy: 100, attack: 0, defense: 0, koth: 0, bonus: 0, penalty: 0 },
            },
          ],
          myTeam: null,
        });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/events/demo-ctf/watch');
    expect(
      await screen.findByRole('heading', { name: '관전 모드', level: 1 }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Red Team')).toBeInTheDocument();
    // 실시간 피드 섹션 (WS 스텁 — 빈 피드 안내 문구)
    expect(screen.getByText('실시간 피드')).toBeInTheDocument();
    expect(screen.getByText('아직 피드 항목이 없습니다')).toBeInTheDocument();
  });

  it('대회 보드에 모드별 내비게이션 링크가 표시된다 (A&D/KoTH 고아 라우트 수정)', async () => {
    const adKothEvent: Event = { ...EVENT, modes: ['attack_defense', 'koth'] };
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
      }
      if (url === '/api/events/demo-ctf') return jsonResponse(200, adKothEvent);
      if (url === '/api/events/demo-ctf/challenges') {
        return jsonResponse(200, { challenges: [] });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/events/demo-ctf');
    expect(
      await screen.findByRole('heading', { name: 'Demo CTF 2026', level: 1 }),
    ).toBeInTheDocument();
    // 모드 칩이 아닌 내비게이션 링크 — 모드별 진입 (UX-1)
    expect(
      screen.getByRole('link', { name: 'Attack & Defense' }),
    ).toHaveAttribute('href', '/events/demo-ctf/attack-defense');
    expect(
      screen.getByRole('link', { name: 'King of the Hill' }),
    ).toHaveAttribute('href', '/events/demo-ctf/king-of-the-hill');
  });

  it('A&D 라우트가 서비스 관리 화면을 렌더한다', async () => {
    const adEvent: Event = { ...EVENT, modes: ['attack_defense'] };
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        // 로그인 상태 — 서비스 생성 폼/관리 액션 노출 (비로그인은 카드 액션만 숨김)
        // 서버 계약: {user:{...}} 래핑 (client.ts me())
        return jsonResponse(200, {
          user: {
            id: 'u1',
            email: 'player@flagstorm.test',
            displayName: 'E2E Player',
            locale: 'ko',
            role: 'player',
            createdAt: '2026-12-01T00:00:00Z',
          },
        });
      }
      if (url === '/api/events/demo-ctf') return jsonResponse(200, adEvent);
      if (url === '/api/events/demo-ctf/services') {
        // 서버 계약: {services:[...]} 래핑
        return jsonResponse(200, {
          services: [
            {
              id: 'svc-1',
              eventId: 'e1',
              teamId: 't1',
              name: 'web-service',
              protocol: 'http',
              internalPort: 8080,
              publicHost: null,
              healthcheck: { type: 'http', path: '/' },
              weights: { attack: 1, defense: 1 },
              status: 'running',
              lastCheckAt: null,
              lastCheckOk: null,
              restartCount: 0,
              createdAt: '2026-12-01T00:00:00Z',
              teamSlug: 'red',
            },
          ],
        });
      }
      if (url === '/api/events/demo-ctf/leaderboard') {
        return jsonResponse(200, {
          eventId: 'e1',
          updatedAt: '2026-12-10T00:00:00Z',
          entries: [],
          myTeam: null,
        });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/events/demo-ctf/attack-defense');
    expect(
      await screen.findByRole('heading', { name: /Attack & Defense/ }),
    ).toBeInTheDocument();
    // 서비스 카드 (방어 상태 섹션)
    expect(await screen.findByText('web-service')).toBeInTheDocument();
    // 서비스 생성 폼 — 원시 키가 아닌 문자열 라벨 버튼 (리뷰 L1 회귀)
    expect(screen.getByRole('button', { name: '서비스 만들기' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'ad.create' })).toBeNull();
  });

  it('KoTH 라우트가 언덕 보드를 렌더한다', async () => {
    const kothEvent: Event = { ...EVENT, modes: ['koth'] };
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
      }
      if (url === '/api/events/demo-ctf') return jsonResponse(200, kothEvent);
      if (url === '/api/events/demo-ctf/hills') {
        // 서버 계약: {hills:[...]} 래핑 (언덕+상태+소유 팀)
        return jsonResponse(200, {
          hills: [
            {
              id: 'hill-1',
              eventId: 'e1',
              name: 'Summit Hill',
              description: 'The main hill',
              captureCondition: { type: 'flag_submit', challengeId: 'c1' },
              holdRatePerSec: 2,
              maxOwners: 1,
              config: {},
              status: 'active',
              createdAt: '2026-12-01T00:00:00Z',
              state: {
                hillId: 'hill-1',
                ownerTeamId: null,
                heldSince: null,
                capturedCount: 0,
                updatedAt: '2026-12-10T00:00:00Z',
              },
              ownerTeam: null,
            },
          ],
        });
      }
      if (url === '/api/events/demo-ctf/leaderboard') {
        return jsonResponse(200, {
          eventId: 'e1',
          updatedAt: '2026-12-10T00:00:00Z',
          entries: [],
          myTeam: null,
        });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/events/demo-ctf/king-of-the-hill');
    expect(
      await screen.findByRole('heading', { name: /King of the Hill/ }),
    ).toBeInTheDocument();
    // 언덕 카드 (소유권 섹션)
    expect(await screen.findByText('Summit Hill')).toBeInTheDocument();
    expect(screen.getByText('미점령')).toBeInTheDocument();
  });

  it('사이버 레인지 라우트가 환경/템플릿 보드를 렌더한다 (M5)', async () => {
    const rangeEvent: Event = { ...EVENT, modes: ['cyber_range'] };
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
      }
      if (url === '/api/events/demo-ctf') return jsonResponse(200, rangeEvent);
      // 서버 계약: {templates:[...]} / {environments:[...]} 래핑
      if (url === '/api/events/demo-ctf/range/templates') {
        return jsonResponse(200, { templates: [] });
      }
      if (url === '/api/events/demo-ctf/range/environments') {
        return jsonResponse(200, { environments: [] });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/events/demo-ctf/range');
    expect(
      await screen.findByRole('heading', { name: /Cyber Range/ }),
    ).toBeInTheDocument();
    // 키 해석 검증 — 원시 키 폴백('range.empty' 등)이 아닌 실제 문구
    expect(await screen.findByText('내 환경')).toBeInTheDocument();
    expect(screen.getByText('템플릿')).toBeInTheDocument();
    expect(screen.getByText('아직 환경이 없습니다')).toBeInTheDocument();
    expect(screen.getByText('아직 템플릿이 없습니다')).toBeInTheDocument();
  });

  it('교육 라우트가 학습 경로/배지 보드를 렌더한다 (M5)', async () => {
    const trainingEvent: Event = { ...EVENT, modes: ['training'] };
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
      }
      if (url === '/api/events/demo-ctf') return jsonResponse(200, trainingEvent);
      // 서버 계약: {paths:[...]} / {badges:[...], earned:[...]} 래핑
      if (url === '/api/events/demo-ctf/training/paths') {
        return jsonResponse(200, { paths: [] });
      }
      if (url === '/api/training/badges') {
        return jsonResponse(200, { badges: [], earned: [] });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderApp('/events/demo-ctf/training');
    expect(
      await screen.findByRole('heading', { name: /Training/ }),
    ).toBeInTheDocument();
    // 키 해석 검증 — 원시 키 폴백이 아닌 실제 문구
    expect(await screen.findByText('학습 경로')).toBeInTheDocument();
    expect(screen.getByText('아직 학습 경로가 없습니다')).toBeInTheDocument();
    expect(screen.getByText('배지')).toBeInTheDocument();
    expect(screen.getByText('아직 배지가 없습니다')).toBeInTheDocument();
  });

  it('알 수 없는 라우트는 404 화면을 보여준다', async () => {
    renderApp('/no-such-page');
    expect(
      await screen.findByRole('heading', { name: '페이지를 찾을 수 없습니다', level: 1 }),
    ).toBeInTheDocument();
  });
});