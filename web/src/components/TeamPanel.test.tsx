import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Team, User } from '@flagstorm/shared';
import { AuthProvider } from '../auth/AuthContext';
import { I18nProvider } from '../i18n';
import { TeamPanel } from './TeamPanel';

/**
 * 팀 패널 테스트 (FR-CU3): 생성/참가 폼 제출 → API 호출 + 성공 피드백,
 * 비로그인 사용자에게는 로그인 안내.
 */

const USER: User = {
  id: 'u1',
  email: 'player@flagstorm.test',
  displayName: 'Player One',
  locale: 'ko',
  role: 'player',
  createdAt: '2026-12-01T00:00:00Z',
};

function makeTeam(overrides: Partial<Team> = {}): Team {
  return {
    id: 't1',
    eventId: 'e1',
    slug: 'alpha-squad',
    name: 'Alpha Squad',
    joinCode: 'ABCD1234',
    createdBy: 'u1',
    createdAt: '2026-12-01T00:00:00Z',
    memberCount: 1,
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderPanel(options: { user?: User | null } = {}) {
  const user = options.user === undefined ? USER : options.user;
  // 테스트 중 조인/생성되는 팀을 누적 — GET 재조회 시 반환된다
  const teams: Team[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/auth/me') {
      return user
        ? jsonResponse(200, { user })
        : jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
    }
    if (url === '/api/events/demo-ctf/teams' && method === 'GET') {
      return jsonResponse(200, { teams });
    }
    if (url === '/api/events/demo-ctf/teams' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { name: string };
      const team = makeTeam({
        name: body.name,
        slug: body.name.toLowerCase().replace(/\s+/g, '-'),
        createdBy: USER.id,
      });
      teams.push(team);
      return jsonResponse(201, team);
    }
    if (url === '/api/events/demo-ctf/teams/join' && method === 'POST') {
      const team = makeTeam({
        id: 't2',
        slug: 'beta-squad',
        name: 'Beta Squad',
        joinCode: 'ZZZZ9999',
        memberCount: 2,
      });
      teams.push(team);
      return jsonResponse(201, {
        team,
        member: { userId: USER.id, role: 'member', joinedAt: '2026-12-01T00:00:00Z' },
      });
    }
    return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
  });
  vi.stubGlobal('fetch', fetchMock);

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <I18nProvider userLocale="ko">
          <MemoryRouter>
            <TeamPanel slug="demo-ctf" />
          </MemoryRouter>
        </I18nProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
  return { fetchMock };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TeamPanel', () => {
  it('비로그인 사용자에게는 로그인 안내를 보여주고 폼은 렌더하지 않는다', async () => {
    renderPanel({ user: null });
    expect(
      await screen.findByRole('heading', { name: '팀', level: 2 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/로그인하면 팀을 만들고 참가할 수 있습니다/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: '팀 만들기' })).toBeNull();
    expect(screen.queryByRole('form', { name: '팀 참가' })).toBeNull();
  });

  it('로그인 사용자에게 생성/참가 폼과 팀 목록을 렌더한다', async () => {
    const { fetchMock } = renderPanel();
    expect(
      await screen.findByRole('heading', { name: '팀', level: 2 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('form', { name: '팀 만들기' })).toBeInTheDocument();
    expect(screen.getByRole('form', { name: '팀 참가' })).toBeInTheDocument();
    // 팀 목록 API 조회 (GET /api/events/:slug/teams — 인증 필요)
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input]) => String(input) === '/api/events/demo-ctf/teams',
        ),
      ).toBe(true);
    });
  });

  it('팀 생성 — POST /teams, 성공 메시지, 목록에 새 팀 + 내 팀 배지', async () => {
    const { fetchMock } = renderPanel();
    fireEvent.change(await screen.findByLabelText('팀 이름'), {
      target: { value: 'Delta Force' },
    });
    fireEvent.click(screen.getByRole('button', { name: '팀 만들기' }));

    // 성공 메시지 (aria-live=status)
    expect(await screen.findByRole('status')).toHaveTextContent(
      '"Delta Force" 팀이 생성되었습니다',
    );
    // POST 본문 — 서버 계약 {name}
    const post = fetchMock.mock.calls.find(
      ([input, init]) =>
        String(init?.method ?? 'GET') === 'POST' &&
        String(input) === '/api/events/demo-ctf/teams',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ name: 'Delta Force' });
    // 재조회 후 목록에 새 팀 표시 (내 팀 배지 포함)
    expect(await screen.findByTestId('team-join-code-delta-force')).toBeInTheDocument();
    expect(screen.getByText('내 팀')).toBeInTheDocument();
    expect(screen.getByText('1명')).toBeInTheDocument();
  });

  it('조인 코드 참가 — POST /teams/join, 성공 메시지', async () => {
    const { fetchMock } = renderPanel();
    fireEvent.change(await screen.findByLabelText('조인 코드'), {
      target: { value: 'ABCD1234' },
    });
    fireEvent.click(screen.getByRole('button', { name: '참가하기' }));

    expect(await screen.findByRole('status')).toHaveTextContent(
      '"Beta Squad" 팀에 참가했습니다',
    );
    const post = fetchMock.mock.calls.find(
      ([input, init]) =>
        String(init?.method ?? 'GET') === 'POST' &&
        String(input) === '/api/events/demo-ctf/teams/join',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ joinCode: 'ABCD1234' });
    // 재조회 후 Join된 팀 표시 (멤버 수 2)
    expect(await screen.findByText('2명')).toBeInTheDocument();
    expect(screen.getByText('내 팀')).toBeInTheDocument();
  });

  it('빈 이름으로는 생성 제출하지 않는다', async () => {
    const { fetchMock } = renderPanel();
    await screen.findByRole('form', { name: '팀 만들기' });
    fireEvent.click(screen.getByRole('button', { name: '팀 만들기' }));
    // 버튼은 빈 이름이면 비활성 — POST 호출 없음
    const posts = fetchMock.mock.calls.filter(
      ([, init]) => String(init?.method ?? 'GET') === 'POST',
    );
    expect(posts).toHaveLength(0);
  });
});