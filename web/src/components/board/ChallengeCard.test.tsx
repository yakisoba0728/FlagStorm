import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Challenge } from '@flagstorm/shared';
import { I18nProvider } from '../../i18n';
import { ChallengeCard } from './ChallengeCard';

type CardData = Pick<
  Challenge,
  'title' | 'category' | 'points' | 'solveCount' | 'myStatus'
>;

function renderCard(challenge: CardData, onOpen = vi.fn()) {
  render(
    <I18nProvider userLocale="ko">
      <ChallengeCard challenge={challenge} onOpen={onOpen} />
    </I18nProvider>,
  );
  return { onOpen };
}

const BASE: CardData = {
  title: 'Easy Pwn',
  category: 'pwn',
  points: 200,
};

describe('board/ChallengeCard', () => {
  it('미해결 상태: 제목/배점/미해결 라벨 표시', () => {
    renderCard({ ...BASE, myStatus: 'unsolved' });
    expect(screen.getByText('Easy Pwn')).toBeInTheDocument();
    expect(screen.getByText('200점')).toBeInTheDocument();
    expect(screen.getByText('미해결')).toBeInTheDocument();
  });

  it('제출됨 상태 라벨 표시', () => {
    renderCard({ ...BASE, myStatus: 'submitted' });
    expect(screen.getByText('제출됨')).toBeInTheDocument();
  });

  it('해결됨 상태 라벨 표시', () => {
    renderCard({ ...BASE, myStatus: 'solved' });
    expect(screen.getByText('해결됨')).toBeInTheDocument();
  });

  it('myStatus 없으면 미해결로 취급', () => {
    renderCard({ ...BASE });
    expect(screen.getByText('미해결')).toBeInTheDocument();
  });

  it('카테고리 Badge와 풀이 수 표시', () => {
    renderCard({ ...BASE, solveCount: 3 });
    expect(screen.getByText('pwn')).toBeInTheDocument();
    expect(screen.getByText('3팀이 해결')).toBeInTheDocument();
  });

  it('클릭 시 onOpen으로 문제 전달', () => {
    const challenge = { ...BASE, myStatus: 'unsolved' as const };
    const { onOpen } = renderCard(challenge);
    fireEvent.click(screen.getByRole('button', { name: /Easy Pwn 문제 열기/ }));
    expect(onOpen).toHaveBeenCalledWith(challenge);
  });

  it('recentlyUpdated — 실시간 갱신 하이라이트 속성', () => {
    const { container } = render(
      <I18nProvider userLocale="ko">
        <ChallengeCard
          challenge={{ ...BASE, myStatus: 'unsolved' }}
          onOpen={vi.fn()}
          recentlyUpdated
        />
      </I18nProvider>,
    );
    expect(container.querySelector('[data-recently-updated="true"]')).not.toBeNull();
  });

  it('list 레이아웃 — 제목/카테고리/상태가 한 행에 렌더', () => {
    render(
      <I18nProvider userLocale="ko">
        <ChallengeCard
          challenge={{ ...BASE, myStatus: 'solved', solveCount: 1 }}
          onOpen={vi.fn()}
          layout="list"
        />
      </I18nProvider>,
    );
    expect(screen.getByText('Easy Pwn')).toBeInTheDocument();
    expect(screen.getByText('해결됨')).toBeInTheDocument();
    expect(screen.getByText('1팀이 해결')).toBeInTheDocument();
  });
});