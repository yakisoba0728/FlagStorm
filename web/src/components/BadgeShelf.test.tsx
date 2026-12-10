import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Badge, UserBadge } from '../api/trainingClient';
import { I18nProvider } from '../i18n';
import { BadgeShelf } from './BadgeShelf';

/**
 * training.* 리소스 키는 ko.ts/en.ts에 등록 완료 — 원시 키 폴백 대신
 * 실제 한국어 문구/보간 결과를 단정한다 (KingOfTheHillCard.test와 동일 전략).
 */

function badgeFixture(overrides: Partial<Badge> = {}): Badge {
  return {
    id: 'badge-1',
    slug: 'first-solve',
    name: 'First Solve',
    description: 'Solve your first challenge',
    icon: '🎯',
    category: 'xp_milestone',
    criteria: { type: 'xp_milestone', xp: 100 },
    eventId: null,
    ...overrides,
  };
}

function userBadgeFixture(overrides: Partial<UserBadge> = {}): UserBadge {
  return {
    userId: 'user-1',
    badgeId: 'badge-1',
    earnedAt: '2026-01-15T00:00:00.000Z',
    ...overrides,
  };
}

function renderShelf(catalog: Badge[], earned: UserBadge[] = []) {
  render(
    <I18nProvider userLocale="ko">
      <BadgeShelf catalog={catalog} earned={earned} />
    </I18nProvider>,
  );
}

describe('BadgeShelf', () => {
  it('빈 카탈로그 — empty 안내', () => {
    renderShelf([]);
    expect(screen.getByText('아직 배지가 없습니다')).toBeInTheDocument();
  });

  it('획득 배지 — earned=true + 아이콘 + 이름 + 획득일', () => {
    renderShelf([badgeFixture()], [userBadgeFixture()]);
    const item = screen.getByTestId('badge-first-solve');
    expect(item).toHaveAttribute('data-earned', 'true');
    expect(item).toHaveTextContent('First Solve');
    expect(screen.getByTestId('badge-earned-date-first-solve')).toBeInTheDocument();
  });

  it('잠긴 배지 — earned=false (회색 스타일)', () => {
    renderShelf([badgeFixture()]);
    const item = screen.getByTestId('badge-first-solve');
    expect(item).toHaveAttribute('data-earned', 'false');
  });

  it('복수 배지 — 획득/잠김 혼합 렌더', () => {
    renderShelf(
      [
        badgeFixture({ id: 'b1', slug: 'one', name: 'One' }),
        badgeFixture({ id: 'b2', slug: 'two', name: 'Two' }),
      ],
      [userBadgeFixture({ badgeId: 'b1' })],
    );
    expect(screen.getByTestId('badge-one')).toHaveAttribute('data-earned', 'true');
    expect(screen.getByTestId('badge-two')).toHaveAttribute('data-earned', 'false');
  });

  it('접근성 — 각 배지에 상태 포함 aria-label (보간된 실제 문구)', () => {
    renderShelf([badgeFixture()], [userBadgeFixture()]);
    const item = screen.getByTestId('badge-first-solve');
    // training.badgeEarnedAria = '획득한 배지: {name}' — 보간 결과 단정
    expect(item.getAttribute('aria-label')).toContain('획득한 배지: First Solve');
  });
});