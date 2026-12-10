/**
 * RulesEditor 컴포넌트 테스트 (M4 T8).
 * fetch 스텁으로 이벤트(현재 규칙) 로드와 시뮬레이터 응답을 제어하고,
 * 규칙 카드 렌더링과 시뮬레이션 실행 → 결과 패널 검증을 수행한다.
 * 'rule.*' 키는 ko.ts/en.ts에 등록 완료 — 원시 키 폴백 대신 실제 한국어
 * 문구를 단정한다.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScoringRule } from '@flagstorm/shared';
import { I18nProvider } from '../i18n';
import { RulesEditor } from './RulesEditor';

const RULE: ScoringRule = {
  id: 'big-solve',
  name: 'Big solve bonus',
  enabled: true,
  trigger: 'flag_submitted',
  conditions: [{ field: 'points', op: 'gte', value: 500 }],
  effects: [
    { type: 'add_points', points: 250 },
    { type: 'notify', channel: 'feed', message: 'big solve!' },
  ],
  version: 1,
  priority: 5,
  limits: { maxActivationsPerTrigger: 3 },
};

const EVENT = {
  id: 'e1',
  slug: 'demo-ctf',
  name: 'Demo CTF',
  description: null,
  status: 'draft',
  modes: ['jeopardy'],
  config: {
    teamPlay: 'team',
    rateLimits: { submissionsPerMinPerTeam: 60 },
  },
  scoringRules: [RULE],
  defaultLocale: 'ko',
  eventDomain: null,
  startsAt: null,
  endsAt: null,
  createdBy: 'u1',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

const SIM_RESULT = {
  events: [
    {
      eventId: 'e1',
      teamId: null,
      type: 'RULE_EFFECT' as const,
      source: 'rule' as const,
      pointsDelta: 250,
      idempotencyKey: 'rule:big-solve:e1:sim:0',
      subject: {},
    },
  ],
  notifications: [{ channel: 'feed' as const, message: 'big solve!' }],
  suppressed: [
    { ruleId: 'loop-rule', reason: 'cycle' as const },
    { ruleId: 'deep-rule', reason: 'depth_limit' as const },
  ],
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderEditor() {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (init?.method === 'POST' && u.endsWith('/rules/simulate')) {
      return jsonResponse(200, SIM_RESULT);
    }
    if (init?.method === 'PATCH' && u.includes('/events/')) {
      return jsonResponse(200, EVENT);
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
        <RulesEditor slug="demo-ctf" />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { ...result, fetchMock };
}

describe('RulesEditor', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('이벤트의 현재 규칙을 카드로 렌더링한다', async () => {
    renderEditor();
    expect(await screen.findByText('채점 규칙')).toBeInTheDocument();
    // 규칙 id/이름이 입력창에 채워진다
    expect(await screen.findByDisplayValue('big-solve')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Big solve bonus')).toBeInTheDocument();
    // priority=5, 한계 필드
    expect(screen.getByDisplayValue('5')).toBeInTheDocument();
    expect(screen.getByDisplayValue('3')).toBeInTheDocument();
  });

  it('시뮬레이터 실행 → 예상 이벤트/알림/억제 결과 패널 표시 (영속화 없음 배지)', async () => {
    const { fetchMock } = renderEditor();
    await screen.findByDisplayValue('big-solve');

    // "실행" 버튼 (rule.simulateRun)
    fireEvent.click(screen.getByRole('button', { name: '실행' }));

    // 시뮬레이션 POST가 나갔는가
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url).endsWith('/rules/simulate') &&
            (init as RequestInit)?.method === 'POST',
        ),
      ).toBe(true);
    });

    // 결과 패널: 이벤트/알림/억제 (데이터 문자열 + 실제 라벨)
    expect(await screen.findByText('예상 이벤트')).toBeInTheDocument();
    expect(screen.getByText(/RULE_EFFECT/)).toBeInTheDocument();
    expect(screen.getByText(/rule:big-solve:e1:sim:0/)).toBeInTheDocument();
    // '알림'은 효과 타입 옵션(rule.effectNotify)과 동명이명 — strong 요소로 한정
    expect(screen.getByText('알림', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByText('억제됨')).toBeInTheDocument();
    // 억제 사유 라벨
    expect(screen.getByText(/순환 참조/)).toBeInTheDocument();
    expect(screen.getByText(/깊이 제한 초과/)).toBeInTheDocument();
    // 영속화 없음 배지 (FR-CU4)
    expect(screen.getByText('영속화 없음')).toBeInTheDocument();
  });

  it('규칙 저장 시 PATCH /events/:slug 로 scoringRules를 보낸다', async () => {
    const { fetchMock } = renderEditor();
    await screen.findByDisplayValue('big-solve');
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes('/events/') && (init as RequestInit)?.method === 'PATCH',
      );
      expect(patch).toBeDefined();
      const body = JSON.parse(String((patch![1] as RequestInit)?.body)) as {
        scoringRules: ScoringRule[];
      };
      expect(body.scoringRules).toHaveLength(1);
      expect(body.scoringRules[0]!.id).toBe('big-solve');
      expect(body.scoringRules[0]!.priority).toBe(5);
      expect(body.scoringRules[0]!.limits).toMatchObject({ maxActivationsPerTrigger: 3 });
      expect(body.scoringRules[0]!.effects).toHaveLength(2);
    });
    expect(await screen.findByText('규칙이 저장되었습니다')).toBeInTheDocument();
  });
});