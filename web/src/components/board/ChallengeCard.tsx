import { useId } from 'react';
import type { Challenge } from '@flagstorm/shared';
import { CheckCircle2, Circle, Clock } from 'lucide-react';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/utils';
import { Badge, type BadgeProps } from '../ui/badge';
import { Card } from '../ui/card';

type ChallengeCardData = Pick<
  Challenge,
  'title' | 'category' | 'points' | 'solveCount' | 'myStatus'
>;

type SolveStatus = NonNullable<Challenge['myStatus']>;

const STATUS_META: Record<
  SolveStatus,
  { icon: typeof Circle; variant: NonNullable<BadgeProps['variant']>; labelKey: string }
> = {
  unsolved: { icon: Circle, variant: 'outline', labelKey: 'board.statusUnsolved' },
  submitted: { icon: Clock, variant: 'warning', labelKey: 'board.statusSubmitted' },
  solved: { icon: CheckCircle2, variant: 'success', labelKey: 'board.statusSolved' },
};

export interface ChallengeCardProps<T extends ChallengeCardData> {
  challenge: T;
  onOpen: (challenge: T) => void;
  /** 실시간 피드 갱신 하이라이트 — 부드러운 상태 표시 (아카센트 링) */
  recentlyUpdated?: boolean;
  /** 배치 — grid(세로 카드) / list(가로 행). 기본 grid */
  layout?: 'grid' | 'list';
}

/**
 * 문제 카드 (UX-2): 제목/카테고리 Badge/포인트/해결 상태를 Card 프리미티브로
 * 표시. 전체 카드가 버튼이라 키보드로 접근 가능하고, 파생 정보는
 * aria-describedby로 보강한다 (NFR-4 — SR 정보 소실 방지).
 * 제네릭으로 완전한 Challenge 또는 부분 데이터(Pick) 모두 허용.
 */
export function ChallengeCard<T extends ChallengeCardData>({
  challenge,
  onOpen,
  recentlyUpdated = false,
  layout = 'grid',
}: ChallengeCardProps<T>) {
  const { t } = useI18n();
  const status = challenge.myStatus ?? 'unsolved';
  const meta = STATUS_META[status];
  const StatusIcon = meta.icon;
  const detailsId = useId();
  const pointsLabel = t('board.points', { points: challenge.points });
  const statusLabel = t(meta.labelKey);

  return (
    <Card
      data-recently-updated={recentlyUpdated ? 'true' : undefined}
      className={cn(
        'h-full transition-all duration-300 hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-lg hover:shadow-primary/5',
        recentlyUpdated && 'border-accent/60 ring-1 ring-accent/40',
      )}
    >
      <button
        type="button"
        onClick={() => onOpen(challenge)}
        aria-label={t('board.openChallenge', { title: challenge.title })}
        aria-describedby={detailsId}
        className={cn(
          'flex w-full rounded-xl text-left transition-colors',
          'focus-visible:ring-2 focus-visible:ring-primary/60 focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
          layout === 'grid' ? 'flex-col gap-2.5 p-4' : 'flex-row items-center justify-between gap-3 px-4 py-3',
        )}
      >
        {layout === 'grid' ? (
          <>
            <span className="flex items-start justify-between gap-2">
              <span className="text-sm font-medium leading-snug text-fg">{challenge.title}</span>
              <Badge variant="muted" className="shrink-0">
                {pointsLabel}
              </Badge>
            </span>
            <span className="flex flex-wrap items-center gap-1.5">
              <Badge variant={meta.variant}>
                <StatusIcon className="h-3 w-3" aria-hidden />
                {statusLabel}
              </Badge>
              <Badge variant="accent">{challenge.category}</Badge>
              {typeof challenge.solveCount === 'number' && (
                <span className="text-xs text-muted">
                  {t('board.solvedBy', { count: challenge.solveCount })}
                </span>
              )}
            </span>
          </>
        ) : (
          <>
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-medium text-fg">{challenge.title}</span>
              <Badge variant="accent" className="shrink-0">
                {challenge.category}
              </Badge>
            </span>
            <span className="flex shrink-0 items-center gap-2">
              {typeof challenge.solveCount === 'number' && (
                <span className="hidden text-xs text-muted sm:inline">
                  {t('board.solvedBy', { count: challenge.solveCount })}
                </span>
              )}
              <Badge variant="muted" className="shrink-0">
                {pointsLabel}
              </Badge>
              <Badge variant={meta.variant} className="shrink-0">
                <StatusIcon className="h-3 w-3" aria-hidden />
                {statusLabel}
              </Badge>
            </span>
          </>
        )}
      </button>
      <span id={detailsId} className="sr-only">
        {pointsLabel} · {statusLabel} · {challenge.category}
      </span>
    </Card>
  );
}