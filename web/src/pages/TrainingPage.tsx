import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { GraduationCap, Route } from 'lucide-react';
import { api, ApiError } from '../api/client';
import {
  trainingApi,
  type TrainingPath,
  type TrainingProgressRow,
} from '../api/trainingClient';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent } from '../components/ui/card';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/feedback';
import { TrainingPathCard } from '../components/training/TrainingPathCard';
import { TrainingBadgeShelf } from '../components/training/TrainingBadgeShelf';

/**
 * Training 모드 화면 — FR-T1..T5: 학습 경로, 진행률/XP/레벨, 배지,
 * 정답 공개 게이팅, 진행 내보내기.
 *
 * 순위 압박 없음(FR-T1): 순위 대신 진행률/XP/배지를 표시한다.
 * XP/배지 변화는 토스트(sonner)로 알림 — 스크린리더는 토스트의 aria-live가
 * 담당한다 (NFR-4).
 *
 * 라우트: /events/:slug/training (App.tsx에서 등록됨).
 */
export default function TrainingPage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const { user } = useAuth();
  const queryClient = useQueryClient();

  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
  });

  const pathsQuery = useQuery({
    queryKey: ['training', 'paths', slug],
    queryFn: () => trainingApi.listPaths(slug),
    enabled: slug.length > 0,
  });

  // 자기 진행률 (인증 시) — XP/레벨/배지
  const progressQuery = useQuery({
    queryKey: ['training', 'progress'],
    queryFn: () => trainingApi.getProgress(),
    enabled: user != null,
  });

  // 배지 카탈로그 (공개)
  const badgesQuery = useQuery({
    queryKey: ['training', 'badges'],
    queryFn: () => trainingApi.listBadges(),
  });

  const advanceMutation = useMutation({
    mutationFn: ({
      path,
      challengeId,
      outcome,
    }: {
      path: TrainingPath;
      challengeId: string;
      outcome: 'attempt' | 'solve' | 'reveal';
    }) =>
      trainingApi.advanceProgress(path.slug, {
        challengeId,
        outcome,
        eventSlug: slug,
      }),
    onSuccess: (result, variables) => {
      const pathName =
        pathsQuery.data?.find((p) => p.slug === variables.path.slug)?.name ??
        variables.path.slug;
      if (result.newBadges.length > 0) {
        toast.success(
          t('training.badgeAwarded', { count: result.newBadges.length, xp: result.xpTotal }),
        );
      } else {
        toast.success(
          t('training.progressUpdated', {
            path: pathName,
            status: t(`training.outcome.${variables.outcome}`),
            xp: result.xpTotal,
          }),
        );
      }
      void queryClient.invalidateQueries({ queryKey: ['training', 'progress'] });
      void queryClient.invalidateQueries({ queryKey: ['training', 'badges'] });
    },
    onError: (err) => {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('common.error'),
      );
    },
  });

  function handleAdvance(
    path: TrainingPath,
    challengeId: string,
    outcome: 'attempt' | 'solve' | 'reveal',
  ) {
    advanceMutation.mutate({ path, challengeId, outcome });
  }

  async function handleExport(format: 'csv' | 'json') {
    try {
      const text = await trainingApi.exportProgress(format);
      // Blob 다운로드 — 호출자(페이지)가 responsibility
      const blob = new Blob([text], {
        type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `training-progress.${format}`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(t('training.exportDone', { format }));
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('common.error'),
      );
    }
  }

  const event = eventQuery.data;
  const paths = pathsQuery.data ?? [];
  const progress = progressQuery.data;
  const badges = badgesQuery.data;
  const rowsByPath = new Map<string, TrainingProgressRow[]>();
  if (progress) {
    for (const row of progress.rows) {
      const list = rowsByPath.get(row.pathSlug) ?? [];
      list.push(row);
      rowsByPath.set(row.pathSlug, list);
    }
  }
  const canExport =
    user != null && (user.role === 'organizer' || user.role === 'admin');

  if (eventQuery.isError) {
    return (
      <div className="flex flex-col items-start gap-4">
        <h1 className="text-2xl font-semibold tracking-tight text-fg">
          {t('board.notFound')}
        </h1>
        <Link to="/">
          <Button variant="outline">{t('board.backToHome')}</Button>
        </Link>
      </div>
    );
  }

  if (!event) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-fg">
            {t('training.heading')} — {event.name}
          </h1>
          <p className="mt-1 text-sm text-muted">{t('training.subheading')}</p>
        </div>
        <nav className="flex items-center gap-2" aria-label={t('training.heading')}>
          <Link to={`/events/${event.slug}`}>
            <Button variant="outline" size="sm">
              {t('training.backToEvent')}
            </Button>
          </Link>
        </nav>
      </div>

      {progress && (
        <section aria-labelledby="training-level-heading" className="flex flex-col gap-3">
          <h2 id="training-level-heading" className="text-lg font-semibold tracking-tight text-fg">
            {t('training.levelHeading')}
          </h2>
          <Card data-testid="training-level-card">
            <CardContent className="flex flex-col gap-3 p-5">
              <div className="flex flex-wrap items-center gap-2" data-testid="training-level-name">
                <span className="text-base font-semibold text-fg">
                  {t(`training.level.${progress.level.name}`)}
                </span>
                <Badge variant="default">
                  {t('training.levelNumber', { level: progress.level.level })}
                </Badge>
                <Badge variant="accent">
                  {t('training.xpTotal', { xp: progress.xpTotal })}
                </Badge>
              </div>
              <div
                role="progressbar"
                aria-valuenow={progress.level.progressPercent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={t('training.levelProgressLabel')}
                data-testid="training-level-progress"
                className="h-2 w-full overflow-hidden rounded-full bg-surface-2"
              >
                <div
                  data-testid="training-level-progress-bar"
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${progress.level.progressPercent}%` }}
                />
              </div>
              {progress.level.nextXp !== null && (
                <p className="text-xs text-muted" data-testid="training-next-level">
                  {t('training.nextLevel', {
                    xp: progress.level.nextXp,
                    percent: progress.level.progressPercent,
                  })}
                </p>
              )}
            </CardContent>
          </Card>
        </section>
      )}

      <section aria-labelledby="training-paths-heading" className="flex flex-col gap-4">
        <h2 id="training-paths-heading" className="text-lg font-semibold tracking-tight text-fg">
          {t('training.pathsHeading')}
        </h2>

        {pathsQuery.isPending && (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <Card key={i} className="p-5" aria-hidden>
                <Skeleton className="h-5 w-3/4" />
                <Skeleton className="mt-3 h-2 w-full" />
                <Skeleton className="mt-4 h-3 w-2/3" />
              </Card>
            ))}
          </div>
        )}
        {pathsQuery.isError && (
          <ErrorState
            message={t('common.error')}
            onRetry={() => void pathsQuery.refetch()}
          />
        )}
        {pathsQuery.isSuccess && paths.length === 0 && (
          <EmptyState icon={Route} title={t('training.pathsEmpty')} />
        )}

        {paths.length > 0 && (
          <ul className="grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
            {paths.map((path) => (
              <li key={path.slug}>
                <TrainingPathCard
                  path={path}
                  rows={rowsByPath.get(path.slug) ?? []}
                  onAdvance={handleAdvance}
                  advancing={advanceMutation.isPending}
                  canAct={user != null}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="training-badges-heading" className="flex flex-col gap-3">
        <h2 id="training-badges-heading" className="text-lg font-semibold tracking-tight text-fg">
          {t('training.badgesHeading')}
        </h2>
        {badgesQuery.isPending && <Skeleton className="h-10 w-full max-w-lg" aria-hidden />}
        {badgesQuery.isError && (
          <ErrorState
            message={t('common.error')}
            onRetry={() => void badgesQuery.refetch()}
          />
        )}
        {badgesQuery.isSuccess && (
          <TrainingBadgeShelf
            catalog={badges?.badges ?? []}
            earned={progress ? progress.badges : (badges?.earned ?? [])}
          />
        )}
      </section>

      {canExport && (
        <section aria-labelledby="training-export-heading" className="flex flex-col gap-3">
          <h2 id="training-export-heading" className="text-lg font-semibold tracking-tight text-fg">
            {t('training.exportHeading')}
          </h2>
          <Card>
            <CardContent className="flex flex-wrap gap-2 p-5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="training-export-csv"
                onClick={() => void handleExport('csv')}
              >
                {t('training.exportCsv')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="training-export-json"
                onClick={() => void handleExport('json')}
              >
                {t('training.exportJson')}
              </Button>
            </CardContent>
          </Card>
        </section>
      )}

      {/* 비로그인 안내 — 진행 액션 없이 카탈로그 탐색만 가능 (FR-T1) */}
      {!user && paths.length > 0 && (
        <p className="flex items-center gap-2 text-sm text-muted">
          <GraduationCap className="h-4 w-4" aria-hidden />
          {t('layout.notAuthenticated')}
        </p>
      )}
    </div>
  );
}