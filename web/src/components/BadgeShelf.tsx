import type { Badge, UserBadge } from '../api/trainingClient';
import { useI18n } from '../i18n';

export interface BadgeShelfProps {
  /** 배지 카탈로그 (전체) */
  catalog: Badge[];
  /** 사용자의 획득 배지 */
  earned: UserBadge[];
}

/**
 * 배지 선반 — FR-T5: 획득 배지(아이콘 + 이름 + 획득일), 잠긴 배지는 회색.
 * 키보드 접근: 각 배지는 리스트 항목 + aria-label(상태 포함).
 */
export function BadgeShelf({ catalog, earned }: BadgeShelfProps) {
  const { t } = useI18n();
  const earnedByBadgeId = new Map(earned.map((e) => [e.badgeId, e]));

  if (catalog.length === 0) {
    return <p className="empty-state">{t('training.badgesEmpty')}</p>;
  }

  return (
    <ul
      style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}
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
            className="chip"
            style={
              isEarned
                ? undefined
                : // 잠김 배지: opacity 0.45는 AA(4.5:1) 미달 — 명시적 muted
                  // 색상(bg-hover 배경 + text-muted 글자)으로 대비 확보 (NFR-4 1.4.3)
                  {
                    background: 'var(--bg-hover)',
                    color: 'var(--text-muted)',
                    filter: 'grayscale(1)',
                  }
            }
            title={badge.description ?? undefined}
          >
            <span aria-hidden="true">{badge.icon ?? '🏅'}</span>{' '}
            {badge.name}
            {isEarned && userBadge && (
              <span className="challenge-meta" style={{ marginLeft: '0.25rem' }} data-testid={`badge-earned-date-${badge.slug}`}>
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