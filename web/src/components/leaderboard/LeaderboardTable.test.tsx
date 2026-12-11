import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { CompetitionMode, LeaderboardEntry } from '@flagstorm/shared';
import { I18nProvider } from '../../i18n';
import { LeaderboardTable, breakdownColumnsFor } from './LeaderboardTable';

function entry(partial: Partial<LeaderboardEntry>): LeaderboardEntry {
  return {
    rank: 1,
    teamId: 't1',
    teamSlug: 'red',
    teamName: 'Red Team',
    total: 300,
    breakdown: { jeopardy: 250, attack: 0, defense: 0, koth: 0, bonus: 50, penalty: 0 },
    ...partial,
  };
}

function renderTable(
  entries: LeaderboardEntry[],
  myTeamId: string | null = null,
  modes: CompetitionMode[] = ['jeopardy'],
) {
  return render(
    <I18nProvider userLocale="ko">
      <LeaderboardTable entries={entries} myTeamId={myTeamId} modes={modes} />
    </I18nProvider>,
  );
}

describe('leaderboard/LeaderboardTable', () => {
  it('순위/팀/총점 헤더와 행을 렌더한다', () => {
    renderTable([entry({})]);
    const table = screen.getByRole('table');
    expect(within(table).getByText('Red Team')).toBeInTheDocument();
    expect(within(table).getByText('300')).toBeInTheDocument();
    expect(within(table).getByText('순위')).toBeInTheDocument();
    expect(within(table).getByText('총점')).toBeInTheDocument();
  });

  it('내 팀 행이 하이라이트되고 내 팀 배지를 가진다', () => {
    const { container } = renderTable(
      [
        entry({ rank: 1, teamId: 't1', teamName: 'Red Team' }),
        entry({ rank: 2, teamId: 't2', teamName: 'Blue Team' }),
      ],
      't1',
    );
    const rows = container.querySelectorAll('tbody tr');
    expect(rows[0].getAttribute('data-my-team')).toBe('true');
    expect(rows[1].getAttribute('data-my-team')).toBeNull();
    const table = screen.getByRole('table');
    expect(within(table).getByText('내 팀')).toBeInTheDocument();
  });

  it('1-3위는 포디움 배지(data-podium), 4위 이후는 일반 숫자', () => {
    const { container } = renderTable([
      entry({ rank: 1, teamId: 't1', teamName: 'A' }),
      entry({ rank: 2, teamId: 't2', teamName: 'B' }),
      entry({ rank: 3, teamId: 't3', teamName: 'C' }),
      entry({ rank: 4, teamId: 't4', teamName: 'D' }),
    ]);
    const table = screen.getByRole('table');
    expect(within(table).getAllByText('1')).toHaveLength(1);
    expect(table.querySelectorAll('[data-podium="true"]')).toHaveLength(3);
    expect(within(table).getByText('4')).toBeInTheDocument();
    // 모바일 카드 폴백도 동일한 포디움 강조를 렌더한다
    expect(container.querySelectorAll('[data-podium="true"]')).toHaveLength(6);
  });

  it('모드에 따라 분해 컬럼이 결정된다', () => {
    const { rerender } = render(
      <I18nProvider userLocale="ko">
        <LeaderboardTable
          entries={[entry({})]}
          myTeamId={null}
          modes={['jeopardy', 'attack_defense', 'koth']}
        />
      </I18nProvider>,
    );
    const table = screen.getByRole('table');
    expect(within(table).getByText('공격')).toBeInTheDocument();
    expect(within(table).getByText('방어')).toBeInTheDocument();
    expect(within(table).getByText('KoTH')).toBeInTheDocument();

    rerender(
      <I18nProvider userLocale="ko">
        <LeaderboardTable entries={[entry({})]} myTeamId={null} modes={['jeopardy']} />
      </I18nProvider>,
    );
    const table2 = screen.getByRole('table');
    expect(within(table2).queryByText('공격')).not.toBeInTheDocument();
    expect(within(table2).getByText('Jeopardy')).toBeInTheDocument();
  });

  it('빈 리더보드는 EmptyState 메시지를 표시한다', () => {
    renderTable([]);
    expect(screen.getByText('아직 점수가 없습니다')).toBeInTheDocument();
  });

  it('모바일 카드 폴백 — 항목별 카드로 렌더한다', () => {
    const { container } = renderTable([
      entry({ rank: 1, teamId: 't1', teamName: 'Red Team' }),
      entry({ rank: 2, teamId: 't2', teamName: 'Blue Team', total: 200 }),
    ]);
    const mobileList = container.querySelector('ul.md\\:hidden');
    expect(mobileList).not.toBeNull();
    expect(mobileList?.querySelectorAll('li')).toHaveLength(2);
    expect(within(mobileList as HTMLElement).getByText('Blue Team')).toBeInTheDocument();
  });

  it('breakdownColumnsFor는 모드 조합별 컬럼을 반환한다', () => {
    expect(breakdownColumnsFor(['jeopardy']).map((c) => c.key)).toEqual(['jeopardy', 'bonus']);
    expect(
      breakdownColumnsFor(['attack_defense', 'koth']).map((c) => c.key),
    ).toEqual(['attack', 'defense', 'koth', 'bonus']);
  });
});