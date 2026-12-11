import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  TrainingPath,
  TrainingProgressRow,
} from '../../api/trainingClient';
import { I18nProvider } from '../../i18n';
import { TrainingPathCard } from './TrainingPathCard';

function pathFixture(overrides: Partial<TrainingPath> = {}): TrainingPath {
  return {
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
    ...overrides,
  };
}

function rowFixture(overrides: Partial<TrainingProgressRow> = {}): TrainingProgressRow {
  return {
    userId: 'u1',
    pathSlug: 'web-basics',
    challengeId: 'c1',
    status: 'solved',
    attempts: 2,
    xpAwarded: 100,
    revealedAt: null,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function renderCard(
  props: Partial<React.ComponentProps<typeof TrainingPathCard>> = {},
) {
  const onAdvance = props.onAdvance ?? vi.fn();
  const path = props.path ?? pathFixture();
  const result = render(
    <I18nProvider userLocale="ko">
      <TrainingPathCard
        path={path}
        rows={props.rows ?? []}
        onAdvance={onAdvance}
        {...props}
      />
    </I18nProvider>,
  );
  return { path, onAdvance, container: result.container };
}

describe('TrainingPathCard', () => {
  it('이름/설명/난이도 배지를 표시한다', () => {
    renderCard();
    expect(screen.getByText('Web Basics')).toBeInTheDocument();
    expect(screen.getByText('HTML/CSS/JS 기초')).toBeInTheDocument();
    expect(
      screen.getByTestId('training-path-difficulty-beginner'),
    ).toHaveTextContent('초보자');
  });

  it('진행률이 없으면 0% 진행 바와 0/2 통계를 표시한다', () => {
    renderCard({ rows: [] });
    const bar = screen.getByTestId('training-path-progress');
    expect(bar).toHaveAttribute('aria-valuenow', '0');
    expect(screen.getByTestId('training-path-stats')).toHaveTextContent('0/2 문제');
    expect(screen.getByTestId('training-path-stats')).toHaveTextContent('XP 0');
  });

  it('진행률 — 솔브/공개 문제 비율로 계산된다 (1/2 = 50%)', () => {
    renderCard({
      rows: [rowFixture({ challengeId: 'c1', status: 'solved', xpAwarded: 100 })],
    });
    expect(screen.getByTestId('training-path-progress')).toHaveAttribute(
      'aria-valuenow',
      '50',
    );
    expect(screen.getByTestId('training-path-progress-bar')).toHaveStyle({
      width: '50%',
    });
    expect(screen.getByTestId('training-path-stats')).toHaveTextContent('1/2 문제');
    expect(screen.getByTestId('training-path-stats')).toHaveTextContent('XP 100');
  });

  it('문제별 상태 배지 — solved=해결됨, 미진행=시작 전', () => {
    renderCard({
      rows: [rowFixture({ challengeId: 'c1', status: 'solved' })],
    });
    expect(
      screen.getByTestId('training-path-challenge-status-c1'),
    ).toHaveTextContent('해결됨');
    expect(
      screen.getByTestId('training-path-challenge-status-c2'),
    ).toHaveTextContent('시작 전');
  });

  it('진행 행이 있으면 XP 칩을 표시한다', () => {
    renderCard({ rows: [rowFixture({ xpAwarded: 120 })] });
    expect(screen.getByTestId('training-path-challenge-xp-c1')).toHaveTextContent(
      '+120XP',
    );
  });

  it('진행 액션 3종 렌더 (canAct=true) — 클릭 시 onAdvance 호출', () => {
    const { path, onAdvance } = renderCard();
    fireEvent.click(screen.getByTestId('training-advance-attempt-c1'));
    expect(onAdvance).toHaveBeenCalledWith(path, 'c1', 'attempt');
    fireEvent.click(screen.getByTestId('training-advance-solve-c1'));
    expect(onAdvance).toHaveBeenCalledWith(path, 'c1', 'solve');
    fireEvent.click(screen.getByTestId('training-advance-reveal-c1'));
    expect(onAdvance).toHaveBeenCalledWith(path, 'c1', 'reveal');
  });

  it('canAct=false — 진행 액션 미표시 (미로그인)', () => {
    renderCard({ canAct: false });
    expect(screen.queryByTestId('training-advance-attempt-c1')).toBeNull();
    expect(screen.queryByTestId('training-advance-solve-c1')).toBeNull();
    expect(screen.queryByTestId('training-advance-reveal-c1')).toBeNull();
  });

  it('advancing — 진행 액션 비활성', () => {
    renderCard({ advancing: true });
    expect(screen.getByTestId('training-advance-solve-c1')).toBeDisabled();
  });

  it('문제는 order 순서로 정렬된다', () => {
    const { container } = renderCard({
      path: pathFixture({
        challenges: [
          { challengeId: 'c-late', order: 9, solutionReveal: { type: 'manual' } },
          { challengeId: 'c-early', order: 1, solutionReveal: { type: 'manual' } },
        ],
      }),
    });
    // 문제 목록의 li 순서만 검사 (하위 배지의 testid와 구분)
    const items = Array.from(container.querySelectorAll('li'));
    expect(items[0]).toHaveAttribute(
      'data-testid',
      'training-path-challenge-c-early',
    );
    expect(items[1]).toHaveAttribute(
      'data-testid',
      'training-path-challenge-c-late',
    );
  });
});