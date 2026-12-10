import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { CompetitionMode, LeaderboardEntry } from '@flagstorm/shared';
import { I18nProvider } from '../i18n';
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

describe('LeaderboardTable', () => {
  it('순위/팀/총점을 렌더한다', () => {
    renderTable([entry({})]);
    expect(screen.getByText('Red Team')).toBeInTheDocument();
    expect(screen.getByText('300')).toBeInTheDocument();
    expect(screen.getByText('순위')).toBeInTheDocument();
    expect(screen.getByText('총점')).toBeInTheDocument();
  });

  it('내 팀 행이 하이라이트되고 스크린리더 라벨을 가진다', () => {
    const { container } = renderTable(
      [entry({ rank: 1, teamId: 't1', teamName: 'Red Team' }), entry({ rank: 2, teamId: 't2', teamName: 'Blue Team' })],
      't1',
    );
    const rows = container.querySelectorAll('tbody tr');
    expect(rows[0].className).toBe('leaderboard-row-mine');
    expect(rows[0].getAttribute('data-my-team')).toBe('true');
    expect(rows[1].className).toBe('');
    expect(screen.getByText('(내 팀)')).toBeInTheDocument();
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
    expect(screen.getByText('공격')).toBeInTheDocument();
    expect(screen.getByText('방어')).toBeInTheDocument();
    expect(screen.getByText('KoTH')).toBeInTheDocument();

    rerender(
      <I18nProvider userLocale="ko">
        <LeaderboardTable entries={[entry({})]} myTeamId={null} modes={['jeopardy']} />
      </I18nProvider>,
    );
    expect(screen.queryByText('공격')).not.toBeInTheDocument();
    expect(screen.getByText('Jeopardy')).toBeInTheDocument();
  });

  it('빈 리더보드는_empty 메시지를 표시한다', () => {
    renderTable([]);
    expect(screen.getByText('아직 점수가 없습니다')).toBeInTheDocument();
  });

  it('breakdownColumnsFor는 모드 조합별 컬럼을 반환한다', () => {
    expect(breakdownColumnsFor(['jeopardy']).map((c) => c.key)).toEqual(['jeopardy', 'bonus']);
    expect(
      breakdownColumnsFor(['attack_defense', 'koth']).map((c) => c.key),
    ).toEqual(['attack', 'defense', 'koth', 'bonus']);
  });
});