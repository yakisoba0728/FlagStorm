import { memo } from 'react';
import type { CompetitionMode, LeaderboardEntry, ScoreBreakdown } from '@flagstorm/shared';
import { useI18n } from '../i18n';

export interface LeaderboardTableProps {
  entries: LeaderboardEntry[];
  /** 내 팀 ID — 해당 행 하이라이트 (UX-4) */
  myTeamId?: string | null;
  /** 이벤트 모드 — 모드별 점수 분해 컬럼 결정 */
  modes: CompetitionMode[];
}

interface BreakdownColumn {
  key: keyof ScoreBreakdown;
  labelKey: string;
}

/** 모드 배열에서 리더보드 분해 컬럼 계산 */
export function breakdownColumnsFor(modes: CompetitionMode[]): BreakdownColumn[] {
  const columns: BreakdownColumn[] = [];
  const effective = modes.length > 0 ? modes : (['jeopardy'] as CompetitionMode[]);
  if (effective.includes('jeopardy')) {
    columns.push({ key: 'jeopardy', labelKey: 'leaderboard.jeopardy' });
  }
  if (effective.includes('attack_defense')) {
    columns.push({ key: 'attack', labelKey: 'leaderboard.attack' });
    columns.push({ key: 'defense', labelKey: 'leaderboard.defense' });
  }
  if (effective.includes('koth')) {
    columns.push({ key: 'koth', labelKey: 'leaderboard.koth' });
  }
  columns.push({ key: 'bonus', labelKey: 'leaderboard.bonus' });
  return columns;
}

/**
 * 실시간 리더보드 테이블 (UX-4): 순위/팀/총점 + 모드별 분해 컬럼,
 * 내 팀 행 하이라이트. 표는 키보드 스크린리더 친화적 시맨틱 사용.
 * memo (L2) — 부모 상태 변경 시 폴링 주기마다 전체 행 재렌더 방지.
 * TanStack Query는 데이터 동일 시 참조 안정적이라 memo 효과 실재.
 */
export const LeaderboardTable = memo(function LeaderboardTable({
  entries,
  myTeamId,
  modes,
}: LeaderboardTableProps) {
  const { t } = useI18n();
  const columns = breakdownColumnsFor(modes);

  return (
    <div className="leaderboard-wrap">
      <table className="leaderboard-table">
        <thead>
          <tr>
            <th scope="col">{t('leaderboard.rank')}</th>
            <th scope="col">{t('leaderboard.team')}</th>
            <th scope="col" className="num">
              {t('leaderboard.total')}
            </th>
            {columns.map((col) => (
              <th key={col.key} scope="col" className="num">
                {t(col.labelKey)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {entries.length === 0 ? (
            <tr>
              <td colSpan={3 + columns.length} className="empty-state">
                {t('leaderboard.empty')}
              </td>
            </tr>
          ) : (
            entries.map((entry) => {
              const isMine = myTeamId != null && entry.teamId === myTeamId;
              return (
                <tr
                  key={entry.teamId}
                  className={isMine ? 'leaderboard-row-mine' : undefined}
                  data-my-team={isMine ? 'true' : undefined}
                >
                  <td className="num">{entry.rank}</td>
                  <td>
                    {entry.teamName}
                    {isMine && (
                      <span className="visually-hidden"> ({t('leaderboard.myTeam')})</span>
                    )}
                  </td>
                  <td className="num">{entry.total}</td>
                  {columns.map((col) => (
                    <td key={col.key} className="num">
                      {entry.breakdown[col.key] ?? 0}
                    </td>
                  ))}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
});