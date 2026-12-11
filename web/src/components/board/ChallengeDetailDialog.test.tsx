import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Challenge } from '@flagstorm/shared';
import { I18nProvider } from '../../i18n';
import { ChallengeDetailDialog } from './ChallengeDetailDialog';

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

const CHALLENGE: Challenge = {
  id: 'c1',
  eventId: 'e1',
  slug: 'easy-pwn',
  title: 'Easy Pwn',
  description: 'Warmup **pwn** challenge',
  category: 'pwn',
  points: 200,
  status: 'published',
  sortOrder: 0,
  config: {
    flag: { type: 'static', value: 'FLAG{x}' },
    hints: [{ id: 'h1', text: 'Think about overflow', cost: 10 }],
  },
  createdBy: 'u1',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

function renderDialog(overrides: Partial<Parameters<typeof ChallengeDetailDialog>[0]> = {}) {
  const props = {
    eventSlug: 'demo-ctf',
    challenge: CHALLENGE,
    purchasedHintIds: new Set<string>(),
    onHintPurchased: vi.fn(),
    onClose: vi.fn(),
    onSolved: vi.fn(),
    ...overrides,
  };
  render(
    <I18nProvider userLocale="ko">
      <ChallengeDetailDialog {...props} />
    </I18nProvider>,
  );
  return props;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('board/ChallengeDetailDialog', () => {
  it('제목/카테고리/배점/설명을 렌더한다', () => {
    renderDialog();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Easy Pwn', level: 2 })).toBeInTheDocument();
    // 카테고리 Badge + 설명 볼드(**pwn**) — 2곳
    expect(screen.getAllByText('pwn').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('200점')).toBeInTheDocument();
    // 설명 마크다운(**볼드**) 렌더 — 단락 텍스트로 단정
    expect(screen.getByText(/Warmup/)).toBeInTheDocument();
  });

  it('힌트 미구매 — 구매 버튼, 클릭 시 API 호출 + onHintPurchased', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/hints/h1/buy')) {
        return jsonResponse(200, {
          submission: {
            id: 's1', eventId: 'e1', teamId: 't1', challengeId: 'c1',
            kind: 'flag', payload: '', idempotencyKey: 'k', result: 'correct',
            pointsAwarded: 0, meta: {}, createdAt: '2026-12-10T00:00:00Z',
          },
          scoringEvents: [],
          teamScoreAfter: 190,
        });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const props = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: /힌트 보기/ }));
    await waitFor(() => {
      expect(props.onHintPurchased).toHaveBeenCalledWith('h1');
    });
    expect(
      fetchMock.mock.calls.some(([input]) => String(input).includes('/hints/h1/buy')),
    ).toBe(true);
  });

  it('구매된 힌트 — 구매 버튼 대신 힌트 내용 표시', () => {
    renderDialog({ purchasedHintIds: new Set(['h1']) });
    expect(screen.getByText('Think about overflow')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /힌트 보기/ })).toBeNull();
  });

  it('정답 제출 — 성공 메시지 + onSolved 호출', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        submission: {
          id: 's1', eventId: 'e1', teamId: 't1', challengeId: 'c1',
          kind: 'flag', payload: 'FLAG{x}', idempotencyKey: 'k', result: 'correct',
          pointsAwarded: 200, meta: {}, createdAt: '2026-12-10T00:00:00Z',
        },
        scoringEvents: [],
        teamScoreAfter: 200,
        firstBlood: true,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const props = renderDialog();
    fireEvent.change(screen.getByRole('textbox', { name: '플래그 제출' }), {
      target: { value: 'FLAG{x}' },
    });
    fireEvent.click(screen.getByRole('button', { name: '제출' }));

    expect(await screen.findByTestId('submit-feedback')).toHaveTextContent(
      /퍼스트 블러드! \+200점/,
    );
    expect(props.onSolved).toHaveBeenCalled();
  });

  it('오답 제출 — 오류 메시지 (alert)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(200, {
          submission: {
            id: 's1', eventId: 'e1', teamId: 't1', challengeId: 'c1',
            kind: 'flag', payload: 'WRONG', idempotencyKey: 'k', result: 'incorrect',
            pointsAwarded: 0, meta: {}, createdAt: '2026-12-10T00:00:00Z',
          },
          scoringEvents: [],
          teamScoreAfter: 0,
        }),
      ),
    );

    renderDialog();
    fireEvent.change(screen.getByRole('textbox', { name: '플래그 제출' }), {
      target: { value: 'WRONG' },
    });
    fireEvent.click(screen.getByRole('button', { name: '제출' }));

    const feedback = await screen.findByTestId('submit-feedback');
    expect(feedback).toHaveTextContent('틀린 플래그입니다');
    expect(feedback).toHaveAttribute('role', 'alert');
  });

  it('닫기 — onClose 호출', () => {
    const props = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: '닫기' }));
    expect(props.onClose).toHaveBeenCalled();
  });
});