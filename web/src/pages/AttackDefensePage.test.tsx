import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event } from '@flagstorm/shared';
import { AuthProvider } from '../auth/AuthContext';
import { I18nProvider } from '../i18n';
import AttackDefensePage from './AttackDefensePage';

const EVENT: Event = {
  id: 'e1',
  slug: 'demo-ctf',
  name: 'Demo CTF 2026',
  description: null,
  status: 'live',
  modes: ['attack_defense'],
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

const USER = {
  id: 'u1',
  email: 'player@flagstorm.test',
  displayName: 'E2E Player',
  locale: 'ko' as const,
  role: 'player',
  createdAt: '2026-12-01T00:00:00Z',
};

const SVC = {
  id: 'svc-1',
  eventId: 'e1',
  teamId: 't1',
  name: 'web-service',
  protocol: 'http' as const,
  internalPort: 8080,
  publicHost: null,
  healthcheck: { type: 'http' as const, path: '/' },
  weights: { attack: 1, defense: 1 },
  status: 'running' as const,
  lastCheckAt: null,
  lastCheckOk: null,
  restartCount: 0,
  createdAt: '2026-12-01T00:00:00Z',
  teamSlug: 'red',
};

const ATTACK_RESPONSE = {
  scoringEvents: [],
  attack: {
    targetServiceId: 'svc-1',
    targetServiceName: 'web-service',
    targetTeamId: 't1',
    basePoints: 100,
    weight: 1.5,
    pointsAwarded: 150,
  },
  teamScoreAfter: 150,
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === null ? '' : JSON.stringify(body)),
  } as Response;
}

/** 실제 네트워크 없이 페이지 API 계약만 스텁한다 */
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

/** 실제 WebSocket 연결 없이 훅 동작만 보장하는 스텁 (App.test와 동일) */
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

function renderPage(initialEntry = '/events/demo-ctf/attack-defense') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <I18nProvider userLocale="ko">
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route path="/events/:slug/attack-defense" element={<AttackDefensePage />} />
            </Routes>
          </MemoryRouter>
          <Toaster />
        </I18nProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

function baseHandler(services: unknown[] = [SVC]) {
  return (url: string, init?: RequestInit): Response | undefined => {
    if (url === '/api/auth/me') return jsonResponse(200, { user: USER });
    if (url === '/api/events/demo-ctf') return jsonResponse(200, EVENT);
    if (url === '/api/events/demo-ctf/services') {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { name: string };
        return jsonResponse(201, { ...SVC, id: 'svc-new', name: body.name });
      }
      return jsonResponse(200, { services });
    }
    if (url === '/api/events/demo-ctf/services/svc-1/attacks') {
      return jsonResponse(201, ATTACK_RESPONSE);
    }
    if (
      url === '/api/events/demo-ctf/services/svc-1' &&
      init?.method === 'DELETE'
    ) {
      return jsonResponse(204, null);
    }
    if (url === '/api/events/demo-ctf/leaderboard') {
      return jsonResponse(200, {
        eventId: 'e1',
        updatedAt: '2026-12-10T00:00:00Z',
        entries: [],
        myTeam: null,
      });
    }
    return undefined;
  };
}

describe('AttackDefensePage', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', NoopWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('헤딩/서비스 카드/생성 폼을 렌더한다 (로그인 상태)', async () => {
    stubFetch(baseHandler());
    renderPage();
    expect(
      await screen.findByRole('heading', { name: /Attack & Defense/, level: 1 }),
    ).toBeInTheDocument();
    expect(await screen.findByText('web-service')).toBeInTheDocument();
    expect(screen.getByText('실행 중')).toBeInTheDocument();
    expect(screen.getByText('http:8080')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '서비스 만들기' })).toBeInTheDocument();
  });

  it('서비스가 없으면 빈 상태와 생성 폼을 표시한다', async () => {
    stubFetch(baseHandler([]));
    renderPage();
    expect(
      await screen.findByText('아직 서비스가 없습니다. 첫 서비스를 만들어 보세요'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '서비스 만들기' })).toBeInTheDocument();
  });

  it('서비스 생성 — POST 후 성공 토스트', async () => {
    const mock = stubFetch(baseHandler());
    renderPage();
    fireEvent.change(await screen.findByLabelText('서비스 이름'), {
      target: { value: 'my-web2' },
    });
    fireEvent.click(screen.getByRole('button', { name: '서비스 만들기' }));

    expect(await screen.findByText('"my-web2" 서비스가 생성되었습니다')).toBeInTheDocument();
    const post = mock.mock.calls.find(
      ([url, init]) =>
        String(url).endsWith('/api/events/demo-ctf/services') &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toMatchObject({
      name: 'my-web2',
      protocol: 'http',
      internalPort: 8080,
    });
  });

  it('카드 "공격" 버튼 — 공격 제출 Dialog-open 후 제출 시 POST + 성공 토스트', async () => {
    const mock = stubFetch(baseHandler());
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '공격' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByRole('heading', { name: '공격 제출' }),
    ).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('근거'), {
      target: { value: 'FLAG{pwned}' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '공격 제출' }));

    expect(await screen.findByText('공격 성공! +150점')).toBeInTheDocument();
    const post = mock.mock.calls.find(
      ([url, init]) =>
        String(url).endsWith('/api/events/demo-ctf/services/svc-1/attacks') &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toMatchObject({
      payload: 'FLAG{pwned}',
    });
  });

  it('서비스 삭제 — 확인 Dialog 경유 DELETE + 성공 토스트', async () => {
    const mock = stubFetch(baseHandler());
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '삭제' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText('서비스를 삭제할까요?'),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '삭제' }));

    expect(
      await screen.findByText('"web-service" 서비스가 삭제되었습니다'),
    ).toBeInTheDocument();
    expect(
      mock.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith('/api/events/demo-ctf/services/svc-1') &&
          (init as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toBeDefined();
  });

  it('리더보드 섹션이 빈 상태를 렌더한다', async () => {
    stubFetch(baseHandler());
    renderPage();
    expect(
      await screen.findByRole('heading', { name: 'A&D 리더보드', level: 2 }),
    ).toBeInTheDocument();
    expect(await screen.findByText('아직 점수가 없습니다')).toBeInTheDocument();
  });
});