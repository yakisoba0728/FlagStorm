import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  TrainingPath,
  TrainingProgressRow,
} from '../api/trainingClient';
import { I18nProvider } from '../i18n';
import { TrainingPathCard } from './TrainingPathCard';

/**
 * training.* 리소스 키는 ko.ts/en.ts에 등록 완료 — 원시 키 폴백 대신 실제
 * 한국어 문구를 단정한다.
 * createTranslator는 미등록 키를 키 문자열 그대로 반환하므로 테스트는
 * 원시 키 폴백을 단정한다 (키 추가 후 문구 단정으로 확장 가능).
 */

const CHALLENGE_A = '55555555-5555-4555-8555-555555555551';
const CHALLENGE_B = '55555555-5555-4555-8555-555555555552';

function pathFixture(overrides: Partial<TrainingPath> = {}): TrainingPath {
  return {
    slug: 'web-basics',
    name: 'Web Basics',
    description: 'Start here',
    difficulty: 'beginner',
    challenges: [
      { challengeId: CHALLENGE_A, order: 1, solutionReveal: { type: 'after_solve' } },
      { challengeId: CHALLENGE_B, order: 2, solutionReveal: { type: 'after_attempts', threshold: 2 } },
    ],
    ...overrides,
  };
}

function progressRow(
  overrides: Partial<TrainingProgressRow> = {},
): TrainingProgressRow {
  return {
    userId: 'user-1',
    pathSlug: 'web-basics',
    challengeId: CHALLENGE_A,
    status: 'solved',
    attempts: 2,
    xpAwarded: 100,
    revealedAt: null,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function renderCard(
  path: TrainingPath,
  rows: TrainingProgressRow[] = [],
  onAdvance = vi.fn(),
  canAct = true,
) {
  render(
    <I18nProvider userLocale="ko">
      <TrainingPathCard
        path={path}
        rows={rows}
        onAdvance={onAdvance}
        canAct={canAct}
      />
    </I18nProvider>,
  );
  return { onAdvance };
}

describe('TrainingPathCard', () => {
  it('경로 카드 — 이름 + 난이도 배지 + 설명', () => {
    renderCard(pathFixture());
    expect(screen.getByTestId('training-path-web-basics')).toBeInTheDocument();
    expect(screen.getByText('Web Basics')).toBeInTheDocument();
    expect(screen.getByTestId('training-path-difficulty-beginner')).toHaveTextContent(
      '초보자',
    );
    expect(screen.getByText('Start here')).toBeInTheDocument();
  });

  it('진행 바 — 문제 수 기준 % 진행 (aria 속성)', () => {
    renderCard(pathFixture(), [progressRow()]);
    const bar = screen.getByTestId('training-path-progress');
    // 2 문제 중 1 솔브 → 50%
    expect(bar).toHaveAttribute('aria-valuenow', '50');
    expect(bar).toHaveAttribute('aria-valuemax', '100');
  });

  it('진행 통계 — 솔브/전체 + XP 합계', () => {
    renderCard(pathFixture(), [progressRow({ xpAwarded: 100 }), progressRow({ challengeId: CHALLENGE_B, status: 'in_progress', xpAwarded: 0 })]);
    // 카운트는 data 속성 + 보간된 문구로 단정 (키 등록 후 인터폴레이션 검증)
    const stats = screen.getByTestId('training-path-stats');
    expect(stats).toHaveAttribute('data-solved', '1');
    expect(stats).toHaveAttribute('data-total', '2');
    expect(stats).toHaveAttribute('data-xp', '100');
    expect(stats).toHaveTextContent('1/2 문제');
    expect(stats).toHaveTextContent('XP 100');
  });

  it('문제별 상태 아이콘/라벨 — solved는 상태 키로 표시', () => {
    renderCard(pathFixture(), [progressRow()]);
    expect(
      screen.getByTestId(`training-path-challenge-status-${CHALLENGE_A}`),
    ).toHaveTextContent('해결됨');
    expect(
      screen.getByTestId(`training-path-challenge-status-${CHALLENGE_B}`),
    ).toHaveTextContent('시작 전');
  });

  it('진행 액션 3종 (attempt/solve/reveal) — 클릭 시 onAdvance', () => {
    const { onAdvance } = renderCard(pathFixture());
    fireEvent.click(screen.getByTestId(`training-advance-attempt-${CHALLENGE_A}`));
    expect(onAdvance).toHaveBeenCalledTimes(1);
    expect(onAdvance.mock.calls[0]).toEqual([
      expect.objectContaining({ slug: 'web-basics' }),
      CHALLENGE_A,
      'attempt',
    ]);
    fireEvent.click(screen.getByTestId(`training-advance-solve-${CHALLENGE_B}`));
    expect(onAdvance.mock.calls[1]![2]).toBe('solve');
    fireEvent.click(screen.getByTestId(`training-advance-reveal-${CHALLENGE_A}`));
    expect(onAdvance.mock.calls[2]![2]).toBe('reveal');
  });

  it('5단 난이도 모두 배지 키 매핑', () => {
    const difficulties = ['beginner', 'intermediate', 'advanced', 'expert', 'master'] as const;
    for (const difficulty of difficulties) {
      const { unmount } = render(
        <I18nProvider userLocale="ko">
          <TrainingPathCard
            path={pathFixture({ difficulty })}
            rows={[]}
            onAdvance={vi.fn()}
          />
        </I18nProvider>,
      );
      expect(
        screen.getByTestId(`training-path-difficulty-${difficulty}`),
      ).toBeInTheDocument();
      unmount();
    }
  });

  it('canAct=false — 진행 액션 버튼 숨김 (미로그인)', () => {
    renderCard(pathFixture(), [], vi.fn(), false);
    expect(
      screen.queryByTestId(`training-advance-attempt-${CHALLENGE_A}`),
    ).not.toBeInTheDocument();
  });
});