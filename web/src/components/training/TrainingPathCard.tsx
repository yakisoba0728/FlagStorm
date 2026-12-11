import {
  CheckCircle2,
  Circle,
  CircleDot,
  Eye,
  type LucideIcon,
} from 'lucide-react';
import type {
  TrainingDifficulty,
  TrainingPath,
  TrainingProgressRow,
  TrainingProgressStatus,
} from '../../api/trainingClient';
import { useI18n } from '../../i18n';
import { Badge, type BadgeProps } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../ui/card';

/** 난이도 티어별 배지 키 (5단 — FR-T5) */
const DIFFICULTY_KEY: Record<TrainingDifficulty, string> = {
  beginner: 'training.difficultyBeginner',
  intermediate: 'training.difficultyIntermediate',
  advanced: 'training.difficultyAdvanced',
  expert: 'training.difficultyExpert',
  master: 'training.difficultyMaster',
};

/** 난이도 티어 → 배지 variant (초보=muted → 달인=success 단계 상승) */
const DIFFICULTY_VARIANT: Record<TrainingDifficulty, NonNullable<BadgeProps['variant']>> = {
  beginner: 'muted',
  intermediate: 'accent',
  advanced: 'default',
  expert: 'warning',
  master: 'success',
};

const STATUS_KEY: Record<TrainingProgressStatus, string> = {
  not_started: 'training.statusNotStarted',
  in_progress: 'training.statusInProgress',
  solved: 'training.statusSolved',
  revealed: 'training.statusRevealed',
};

/** 문제 진행 상태 → 배지 variant (의미 색) */
const STATUS_VARIANT: Record<TrainingProgressStatus, NonNullable<BadgeProps['variant']>> = {
  not_started: 'outline',
  in_progress: 'accent',
  solved: 'success',
  revealed: 'default',
};

/** 문제 진행 상태 → 아이콘 (시각 이중 부호) */
const STATUS_ICON: Record<TrainingProgressStatus, { icon: LucideIcon; className: string }> = {
  not_started: { icon: Circle, className: 'text-muted' },
  in_progress: { icon: CircleDot, className: 'text-accent' },
  solved: { icon: CheckCircle2, className: 'text-success' },
  revealed: { icon: Eye, className: 'text-primary' },
};

export interface TrainingPathCardProps {
  path: TrainingPath;
  /** 이 경로의 진행률 행 (없으면 전체 not_started) */
  rows: TrainingProgressRow[];
  /** 문제 진행 트리거 (시도/솔브/정답 공개) */
  onAdvance: (
    path: TrainingPath,
    challengeId: string,
    outcome: 'attempt' | 'solve' | 'reveal',
  ) => void | Promise<void>;
  /** 진행 중 (버튼 비활성) */
  advancing?: boolean;
  /** 액션 노출 여부 (미로그인이면 숨김) */
  canAct?: boolean;
}

/**
 * 학습 경로 카드 — FR-T1/T3: 이름, 난이도 티어 배지(5단), 진행 바(% 솔브),
 * XP 합계, 문제별 상태 아이콘 + 진행 액션. 순위 압박 없는 메타 표시.
 */
export function TrainingPathCard({
  path,
  rows,
  onAdvance,
  advancing = false,
  canAct = true,
}: TrainingPathCardProps) {
  const { t } = useI18n();
  const total = path.challenges.length;
  const rowByChallenge = new Map(rows.map((r) => [r.challengeId, r]));
  const solvedCount = rows.filter(
    (r) => r.status === 'solved' || r.status === 'revealed',
  ).length;
  const percent = total === 0 ? 0 : Math.round((solvedCount / total) * 100);
  const xpSum = rows.reduce((sum, r) => sum + r.xpAwarded, 0);

  return (
    <Card className="h-full" data-testid={`training-path-${path.slug}`}>
      <CardHeader className="flex-row items-start justify-between gap-3 pb-3">
        <CardTitle className="text-base leading-snug">{path.name}</CardTitle>
        <Badge
          variant={DIFFICULTY_VARIANT[path.difficulty]}
          className="shrink-0"
          data-testid={`training-path-difficulty-${path.difficulty}`}
        >
          {t(DIFFICULTY_KEY[path.difficulty] ?? 'training.difficultyBeginner')}
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 pt-0">
        {path.description && <CardDescription>{path.description}</CardDescription>}

        <div className="flex flex-col gap-1.5">
          <div
            role="progressbar"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={t('training.progressLabel')}
            data-testid="training-path-progress"
            className="h-2 w-full overflow-hidden rounded-full bg-surface-2"
          >
            <div
              data-testid="training-path-progress-bar"
              className="h-full rounded-full bg-primary transition-all"
              style={{ width: `${percent}%` }}
            />
          </div>
          <p
            className="text-xs text-muted"
            data-testid="training-path-stats"
            data-solved={solvedCount}
            data-total={total}
            data-xp={xpSum}
          >
            {t('training.pathProgress', { solved: solvedCount, total })}
            {' · '}
            {t('training.pathXp', { xp: xpSum })}
          </p>
        </div>

        <ul className="flex list-none flex-col gap-2 p-0">
          {[...path.challenges]
            .sort((a, b) => a.order - b.order)
            .map((c) => {
              const row = rowByChallenge.get(c.challengeId);
              const status: TrainingProgressStatus = row?.status ?? 'not_started';
              const meta = STATUS_ICON[status] ?? STATUS_ICON.not_started;
              const StatusIcon = meta.icon;
              return (
                <li
                  key={c.challengeId}
                  className="flex flex-wrap items-center gap-2"
                  data-testid={`training-path-challenge-${c.challengeId}`}
                >
                  <StatusIcon className={`h-4 w-4 shrink-0 ${meta.className}`} aria-hidden />
                  <Badge
                    variant={STATUS_VARIANT[status] ?? 'outline'}
                    data-testid={`training-path-challenge-status-${c.challengeId}`}
                  >
                    {t(STATUS_KEY[status] ?? 'training.statusNotStarted')}
                  </Badge>
                  {row && (
                    <Badge
                      variant="muted"
                      data-testid={`training-path-challenge-xp-${c.challengeId}`}
                    >
                      {t('training.xpChip', { xp: row.xpAwarded })}
                    </Badge>
                  )}
                  {canAct && (
                    <span className="ml-auto flex gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={advancing}
                        aria-label={t('training.advanceAttemptAria')}
                        data-testid={`training-advance-attempt-${c.challengeId}`}
                        onClick={() => void onAdvance(path, c.challengeId, 'attempt')}
                      >
                        {t('training.advanceAttempt')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={advancing}
                        aria-label={t('training.advanceSolveAria')}
                        data-testid={`training-advance-solve-${c.challengeId}`}
                        onClick={() => void onAdvance(path, c.challengeId, 'solve')}
                      >
                        {t('training.advanceSolve')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={advancing}
                        aria-label={t('training.advanceRevealAria')}
                        data-testid={`training-advance-reveal-${c.challengeId}`}
                        onClick={() => void onAdvance(path, c.challengeId, 'reveal')}
                      >
                        {t('training.advanceReveal')}
                      </Button>
                    </span>
                  )}
                </li>
              );
            })}
        </ul>
      </CardContent>
    </Card>
  );
}