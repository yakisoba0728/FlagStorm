import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Toaster } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Event } from '@flagstorm/shared';
import type {
  RangeEnvironment,
  RangeTemplate,
} from '../api/rangesClient';
import { AuthProvider } from '../auth/AuthContext';
import { I18nProvider } from '../i18n';
import RangePage from './RangePage';

const EVENT: Event = {
  id: 'e1',
  slug: 'demo-ctf',
  name: 'Demo CTF 2026',
  description: null,
  status: 'live',
  modes: ['cyber_range'],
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

const ORGANIZER = {
  id: 'u1',
  email: 'org@flagstorm.test',
  displayName: 'E2E Organizer',
  locale: 'ko' as const,
  role: 'organizer',
  createdAt: '2026-12-01T00:00:00Z',
};

const ENV: RangeEnvironment = {
  instance: {
    id: 'env-1',
    eventId: 'e1',
    teamId: 't1',
    provider: 'docker',
    kind: 'range',
    status: 'running',
    endpoint: 'range-1.test:8080',
    lastAccessedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
  },
  template: { id: 'tpl-1', slug: 'web-range', name: 'Web Range', version: 2 },
  specSnapshot: null,
  objectives: [
    { id: 'o1', title: 'Deploy web', points: 50, completed: true },
    { id: 'o2', title: 'Secure DB', points: 30, completed: false },
  ],
  rangeScore: 50,
  teamSlug: 'red',
};

const TEMPLATE: RangeTemplate = {
  id: 'tpl-1',
  eventId: 'e1',
  slug: 'web-range',
  name: 'Web Range',
  description: '기본 웹 토폴로지',
  version: 2,
  topology: [
    {
      name: 'web',
      image: 'nginx:alpine',
      ports: [{ internal: 80, protocol: 'http' }],
      healthcheck: { type: 'http', path: '/' },
    },
  ],
  quotas: { cpu: '1', memoryMb: 512 },
  objectives: [
    { id: 'o1', title: 'Deploy web', points: 50, check: { type: 'health' } },
  ],
  status: 'published',
  createdBy: 'u1',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === null ? '' : JSON.stringify(body)),
  } as Response;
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

function baseHandler() {
  return (url: string, init?: RequestInit): Response | undefined => {
    if (url === '/api/auth/me') return jsonResponse(200, { user: ORGANIZER });
    if (url === '/api/events/demo-ctf') return jsonResponse(200, EVENT);
    if (url === '/api/events/demo-ctf/range/templates') {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { name: string };
        return jsonResponse(201, { ...TEMPLATE, id: 'tpl-new', name: body.name });
      }
      return jsonResponse(200, { templates: [TEMPLATE] });
    }
    if (url === '/api/events/demo-ctf/range/environments') {
      return jsonResponse(200, { environments: [ENV] });
    }
    if (url === '/api/range/environments/env-1/actions') {
      const body = JSON.parse(String(init?.body)) as { action: string };
      return jsonResponse(200, {
        action: body.action,
        environment: {
          ...ENV,
          instance: {
            ...ENV.instance,
            status: body.action === 'destroy' ? 'destroyed' : 'running',
          },
        },
      });
    }
    return undefined;
  };
}

function renderPage(initialEntry = '/events/demo-ctf/range') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <I18nProvider userLocale="ko">
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route path="/events/:slug/range" element={<RangePage />} />
            </Routes>
          </MemoryRouter>
          <Toaster />
        </I18nProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe('RangePage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('환경 카드/템플릿 카드/생성 폼을 렌더한다 (organizer)', async () => {
    stubFetch(baseHandler());
    renderPage();
    expect(
      await screen.findByRole('heading', { name: /Cyber Range/, level: 1 }),
    ).toBeInTheDocument();
    // 환경 카드 — 상태 배지 + 템플릿 라벨 + 목표 진행
    expect(await screen.findByTestId('range-env-env-1')).toBeInTheDocument();
    expect(screen.getByTestId('range-env-status')).toHaveTextContent('실행 중');
    expect(screen.getByTestId('range-env-template')).toHaveTextContent(
      '템플릿: web-range (v2)',
    );
    expect(screen.getByTestId('range-env-progress')).toHaveTextContent('목표 1/2 달성');
    // 템플릿 카드 — 버전/노드/쿼터/수정 가능 배지
    expect(screen.getByTestId('range-template-tpl-1')).toBeInTheDocument();
    expect(screen.getByTestId('range-template-version')).toHaveTextContent('v2');
    expect(screen.getByTestId('range-template-nodes')).toHaveTextContent('노드 1개');
    expect(screen.getByTestId('range-template-quotas')).toHaveTextContent('CPU 1코어');
    expect(screen.getByText('수정 가능')).toBeInTheDocument();
    // 생성 폼 (organizer — FR-C1)
    expect(screen.getByLabelText('템플릿 슬러그')).toBeInTheDocument();
  });

  it('빈 목록 — 환경/템플릿 빈 상태를 표시한다', async () => {
    stubFetch((url) => {
      if (url === '/api/auth/me') return jsonResponse(200, { user: ORGANIZER });
      if (url === '/api/events/demo-ctf') return jsonResponse(200, EVENT);
      if (url === '/api/events/demo-ctf/range/templates') {
        return jsonResponse(200, { templates: [] });
      }
      if (url === '/api/events/demo-ctf/range/environments') {
        return jsonResponse(200, { environments: [] });
      }
      return undefined;
    });
    renderPage();
    expect(await screen.findByText('아직 환경이 없습니다')).toBeInTheDocument();
    expect(await screen.findByText('아직 템플릿이 없습니다')).toBeInTheDocument();
  });

  it('템플릿 생성 — POST 후 성공 토스트', async () => {
    const mock = stubFetch(baseHandler());
    renderPage();
    fireEvent.change(await screen.findByTestId('range-create-slug'), {
      target: { value: 'db-range' },
    });
    fireEvent.change(screen.getByTestId('range-create-name'), {
      target: { value: 'DB Range' },
    });
    fireEvent.click(screen.getByTestId('range-create-submit'));

    expect(
      await screen.findByText('템플릿 "DB Range"이(가) 생성되었습니다'),
    ).toBeInTheDocument();
    const post = mock.mock.calls.find(
      ([url, init]) =>
        String(url).endsWith('/api/events/demo-ctf/range/templates') &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toMatchObject({
      slug: 'db-range',
      name: 'DB Range',
    });
  });

  it('시작 액션 — 즉시 POST actions + 성공 토스트', async () => {
    const mock = stubFetch(baseHandler());
    renderPage();
    fireEvent.click(await screen.findByTestId('range-env-action-start'));

    expect(
      await screen.findByText('"시작" 액션이 적용되었습니다 — 상태: running'),
    ).toBeInTheDocument();
    const post = mock.mock.calls.find(
      ([url, init]) =>
        String(url) === '/api/range/environments/env-1/actions' &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({
      action: 'start',
    });
  });

  it('파기 액션 — 확인 Dialog 경유 POST actions (파괴적 액션)', async () => {
    const mock = stubFetch(baseHandler());
    renderPage();
    fireEvent.click(await screen.findByTestId('range-env-action-destroy'));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('환경을 파기할까요?')).toBeInTheDocument();
    // 확인 전에는 액션 API가 호출되지 않는다
    expect(
      mock.mock.calls.find(
        ([url]) => String(url) === '/api/range/environments/env-1/actions',
      ),
    ).toBeUndefined();

    fireEvent.click(within(dialog).getByRole('button', { name: '파기' }));

    expect(
      await screen.findByText(
        '"파기" 액션이 적용되었습니다 — 상태: destroyed',
      ),
    ).toBeInTheDocument();
    const post = mock.mock.calls.find(
      ([url, init]) =>
        String(url) === '/api/range/environments/env-1/actions' &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({
      action: 'destroy',
    });
  });

  it('미로그인 — 액션 버튼 없이 카드만 표시한다', async () => {
    stubFetch((url) => {
      if (url === '/api/auth/me') {
        return jsonResponse(401, {
          error: { code: 'unauthorized', message: 'Unauthorized' },
        });
      }
      if (url === '/api/events/demo-ctf') return jsonResponse(200, EVENT);
      if (url === '/api/events/demo-ctf/range/templates') {
        return jsonResponse(200, { templates: [] });
      }
      if (url === '/api/events/demo-ctf/range/environments') {
        return jsonResponse(200, { environments: [ENV] });
      }
      return undefined;
    });
    renderPage();
    expect(await screen.findByTestId('range-env-env-1')).toBeInTheDocument();
    expect(screen.queryByTestId('range-env-action-start')).toBeNull();
    expect(screen.queryByTestId('range-create-slug')).toBeNull();
  });
});