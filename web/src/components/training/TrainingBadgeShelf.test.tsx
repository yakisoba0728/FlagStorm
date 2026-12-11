import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Badge, UserBadge } from '../../api/trainingClient';
import { I18nProvider } from '../../i18n';
import { TrainingBadgeShelf } from './TrainingBadgeShelf';

function badgeFixture(overrides: Partial<Badge> = {}): Badge {
  return {
    id: 'b1',
    slug: 'first-solve',
    name: 'First Solve',
    description: '첫 문제 해결',
    icon: '🥇',
    category: 'solve',
    criteria: {},
    eventId: null,
    ...overrides,
  };
}

function userBadgeFixture(overrides: Partial<UserBadge> = {}): UserBadge {
  return {
    userId: 'u1',
    badgeId: 'b1',
    earnedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function renderShelf(
  props: Partial<React.ComponentProps<typeof TrainingBadgeShelf>> = {},
) {
  render(
    <I18nProvider userLocale="ko">
      <TrainingBadgeShelf
        catalog={props.catalog ?? [badgeFixture()]}
        earned={props.earned ?? []}
      />
    </I18nProvider>,
  );
}

describe('TrainingBadgeShelf', () => {
  it('카탈로그가 비어 있으면 빈 상태 문구를 표시한다', () => {
    renderShelf({ catalog: [] });
    expect(screen.getByText('아직 배지가 없습니다')).toBeInTheDocument();
  });

  it('미획득 배지 — data-earned=false와 잠금 aria-label', () => {
    renderShelf({ earned: [] });
    const chip = screen.getByTestId('badge-first-solve');
    expect(chip).toHaveAttribute('data-earned', 'false');
    expect(chip).toHaveAttribute('aria-label', '미획득 배지: First Solve');
    expect(screen.getByText('First Solve')).toBeInTheDocument();
    expect(screen.queryByTestId('badge-earned-date-first-solve')).toBeNull();
  });

  it('획득 배지 — data-earned=true, 획득일, 획득 aria-label', () => {
    renderShelf({ earned: [userBadgeFixture()] });
    const chip = screen.getByTestId('badge-first-solve');
    expect(chip).toHaveAttribute('data-earned', 'true');
    expect(chip).toHaveAttribute('aria-label', '획득한 배지: First Solve');
    expect(screen.getByTestId('badge-earned-date-first-solve')).toBeInTheDocument();
  });

  it('여러 배지 — 카탈로그 순서대로 모두 렌더한다', () => {
    renderShelf({
      catalog: [
        badgeFixture({ id: 'b1', slug: 'alpha' }),
        badgeFixture({ id: 'b2', slug: 'beta' }),
      ],
      earned: [userBadgeFixture({ badgeId: 'b2' })],
    });
    expect(screen.getByTestId('badge-alpha')).toHaveAttribute('data-earned', 'false');
    expect(screen.getByTestId('badge-beta')).toHaveAttribute('data-earned', 'true');
  });
});