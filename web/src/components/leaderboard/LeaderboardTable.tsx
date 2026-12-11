import { memo } from 'react';
import type { CompetitionMode, LeaderboardEntry, ScoreBreakdown } from '@flagstorm/shared';
import { Trophy } from 'lucide-react';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/utils';
import { Badge, type BadgeProps } from '../ui/badge';
import { EmptyState } from '../ui/feedback';

export interface LeaderboardTableProps {
  entries: LeaderboardEntry[];
  /** 내 팀 ID — 해당 행/카드 하이라이트 (UX-4) */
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

/** 1-3위 포디움 배지 variant (의미 색 토큰 — 하드코딩 색 금지) */
const PODIUM_VARIANT: Record<number, NonNullable<BadgeProps['variant']>> = {
  1: 'accent',
  2: 'success',
  3: 'warning',
};

function RankCell({ rank }: { rank: number }) {
  const variant = PODIUM_VARIANT[rank];
  if (!variant) {
    return (
      <span data-podium={undefined} className="text-sm tabular-nums text-muted">
        {rank}
      </span>
    );
  }
  return (
    <Badge variant={variant} data-podium="true" className="min-w-8 justify-center">
      <Trophy className="h-3 w-3" aria-hidden />
      {rank}
    </Badge>
  );
}

/**
 * 실시간 리더보드 테이블 (UX-4): 순위/팀/총점 + 모드별 분해 컬럼,
 * 내 팀 행 하이라이트. 데스크톱은 시맨틱 테이블(thead muted, 행 hover
 * bg-surface-2), 모바일은 카드로 폴백한다. 1-3위는 포디움 배지 강조.
 * memo (L2) — 부모 상태 변경 시 폴링 주기마다 전체 행 재렌더 방지.
 */
export const LeaderboardTable = memo(function LeaderboardTable({
  entries,
  myTeamId,
  modes,
}: LeaderboardTableProps) {
  const { t } = useI18n();
  const columns = breakdownColumnsFor(modes);

  if (entries.length === 0) {
    return <EmptyState icon={Trophy} title={t('leaderboard.empty')} />;
  }

  return (
    <div className="flex flex-col gap-3">
      {/* 데스크톱 테이블 */}
      <div className="hidden overflow-hidden rounded-xl border border-line bg-surface md:block">
        <table className="w-full text-sm">
          <caption className="sr-only">{t('leaderboard.heading')}</caption>
          <thead>
            <tr className="border-b border-line bg-surface-2/50 text-left text-xs font-medium text-muted">
              <th scope="col" className="px-4 py-3">
                {t('leaderboard.rank')}
              </th>
              <th scope="col" className="px-4 py-3">
                {t('leaderboard.team')}
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                {t('leaderboard.total')}
              </th>
              {columns.map((col) => (
                <th key={col.key} scope="col" className="px-4 py-3 text-right">
                  {t(col.labelKey)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => {
              const isMine = myTeamId != null && entry.teamId === myTeamId;
              return (
                <tr
                  key={entry.teamId}
                  data-my-team={isMine ? 'true' : undefined}
                  className={cn(
                    'border-b border-line/60 transition-colors last:border-b-0 hover:bg-surface-2',
                    isMine && 'bg-primary/10 hover:bg-primary/15',
                  )}
                >
                  <td className="px-4 py-3">
                    <RankCell rank={entry.rank} />
                  </td>
                  <td className="px-4 py-3 font-medium text-fg">
                    {entry.teamName}
                    {isMine && (
                      <Badge variant="default" className="ml-2">
                        {t('leaderboard.myTeam')}
                      </Badge>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right font-semibold tabular-nums text-fg">
                    {entry.total}
                  </td>
                  {columns.map((col) => (
                    <td
                      key={col.key}
                      className="px-4 py-3 text-right tabular-nums text-muted"
                    >
                      {entry.breakdown[col.key] ?? 0}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* 모바일 카드 폴백 */}
      <ul className="grid list-none gap-2 p-0 md:hidden">
        {entries.map((entry) => {
          const isMine = myTeamId != null && entry.teamId === myTeamId;
          return (
            <li key={entry.teamId}>
              <div
                data-my-team={isMine ? 'true' : undefined}
                className={cn(
                  'flex items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3',
                  isMine && 'border-primary/40 bg-primary/10',
                )}
              >
                <RankCell rank={entry.rank} />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 text-sm font-medium text-fg">
                    <span className="truncate">{entry.teamName}</span>
                    {isMine && (
                      <Badge variant="default" className="shrink-0">
                        {t('leaderboard.myTeam')}
                      </Badge>
                    )}
                  </p>
                  <p className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted">
                    {columns.map((col) => (
                      <span key={col.key}>
                        {t(col.labelKey)}: {entry.breakdown[col.key] ?? 0}
                      </span>
                    ))}
                  </p>
                </div>
                <span className="text-sm font-semibold tabular-nums text-fg">
                  {entry.total}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
});