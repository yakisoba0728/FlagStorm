import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Challenge } from '@flagstorm/shared';
import { I18nProvider } from '../i18n';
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

describe('ChallengeCard', () => {
  it('미해결 상태: 제목/배점/미해결 라벨과 아이콘 표시', () => {
    renderCard({ ...BASE, myStatus: 'unsolved' });
    expect(screen.getByText('Easy Pwn')).toBeInTheDocument();
    expect(screen.getByText('200점')).toBeInTheDocument();
    expect(screen.getByText('미해결')).toBeInTheDocument();
  });

  it('제출됨 상태 라벨 표시', () => {
    renderCard({ ...BASE, myStatus: 'submitted' });
    expect(screen.getByText('제출됨')).toBeInTheDocument();
  });

  it('해결됨 상태: 라벨 + solved 카드 클래스', () => {
    const { container } = render(
      <I18nProvider userLocale="ko">
        <ChallengeCard challenge={{ ...BASE, myStatus: 'solved' }} onOpen={vi.fn()} />
      </I18nProvider>,
    );
    expect(screen.getByText('해결됨')).toBeInTheDocument();
    expect(container.querySelector('.challenge-card-solved')).not.toBeNull();
  });

  it('myStatus 없으면 미해결로 취급', () => {
    renderCard({ ...BASE });
    expect(screen.getByText('미해결')).toBeInTheDocument();
  });

  it('풀이 수가 있으면 표시', () => {
    renderCard({ ...BASE, solveCount: 3 });
    expect(screen.getByText('3팀이 해결')).toBeInTheDocument();
  });

  it('클릭 시 onOpen으로 문제 전달', () => {
    const challenge = { ...BASE, myStatus: 'unsolved' as const };
    const { onOpen } = renderCard(challenge);
    fireEvent.click(screen.getByRole('button', { name: /Easy Pwn 문제 열기/ }));
    expect(onOpen).toHaveBeenCalledWith(challenge);
  });
});