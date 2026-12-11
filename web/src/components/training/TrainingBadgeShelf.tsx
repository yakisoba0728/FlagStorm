import { Award } from 'lucide-react';
import type {
  Badge as TrainingBadge,
  UserBadge,
} from '../../api/trainingClient';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/utils';
import { EmptyState } from '../ui/feedback';

export interface TrainingBadgeShelfProps {
  /** 배지 카탈로그 (전체) */
  catalog: TrainingBadge[];
  /** 사용자의 획득 배지 */
  earned: UserBadge[];
}

/**
 * 배지 선반 — FR-T5: 획득 배지(아이콘 + 이름 + 획득일), 잠긴 배지는
 * muted 토큰 + grayscale로 대비 확보(NFR-4 1.4.3)하며 구분한다.
 * 각 배지는 리스트 항목 + aria-label(상태 포함)로 키보드 접근 가능하다.
 */
export function TrainingBadgeShelf({ catalog, earned }: TrainingBadgeShelfProps) {
  const { t } = useI18n();
  const earnedByBadgeId = new Map(earned.map((e) => [e.badgeId, e]));

  if (catalog.length === 0) {
    return <EmptyState icon={Award} title={t('training.badgesEmpty')} />;
  }

  return (
    <ul
      className="flex list-none flex-wrap gap-2 p-0"
      aria-label={t('training.badgesHeading')}
    >
      {catalog.map((badge) => {
        const userBadge = earnedByBadgeId.get(badge.id);
        const isEarned = userBadge !== undefined;
        return (
          <li
            key={badge.id}
            data-testid={`badge-${badge.slug}`}
            data-earned={isEarned ? 'true' : 'false'}
            aria-label={
              isEarned
                ? t('training.badgeEarnedAria', { name: badge.name })
                : t('training.badgeLockedAria', { name: badge.name })
            }
            title={badge.description ?? undefined}
            className={cn(
              'flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm',
              isEarned
                ? 'border-success/30 bg-success/10 text-fg'
                : 'border-line bg-surface text-muted',
            )}
          >
            <span aria-hidden="true" className={cn('text-base', !isEarned && 'grayscale')}>
              {badge.icon ?? '🏅'}
            </span>
            <span className="font-medium">{badge.name}</span>
            {isEarned && userBadge && (
              <span
                className="text-xs text-muted"
                data-testid={`badge-earned-date-${badge.slug}`}
              >
                {t('training.badgeEarnedDate', {
                  date: new Date(userBadge.earnedAt).toLocaleDateString(),
                })}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}