import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import {
  trainingApi,
  type TrainingPath,
  type TrainingProgressRow,
} from '../api/trainingClient';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { TrainingPathCard } from '../components/TrainingPathCard';
import { BadgeShelf } from '../components/BadgeShelf';

/**
 * Training 모드 화면 — FR-T1..T5: 학습 경로, 진행률/XP/레벨, 배지,
 * 정답 공개 게이팅, 진행 내보내기.
 *
 * 순위 압박 없음(FR-T1): 순위 대신 진행률/XP/배지를 표시한다.
 * XP/배지 변화는 aria-live 영역으로 알림 (NFR-4).
 *
 * 라우트: /events/:slug/training (App.tsx 와이어링 대상 — 보고 참조).
 */
export default function TrainingPage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const { user } = useAuth();
  const queryClient = useQueryClient();

  const [liveMessage, setLiveMessage] = useState<string | null>(null);
  const [advancing, setAdvancing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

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
      setLiveMessage(
        t('training.progressUpdated', {
          path: pathName,
          status: t(`training.outcome.${variables.outcome}`),
          xp: result.xpTotal,
        }),
      );
      if (result.newBadges.length > 0) {
        setLiveMessage(
          t('training.badgeAwarded', { count: result.newBadges.length, xp: result.xpTotal }),
        );
      }
      void queryClient.invalidateQueries({ queryKey: ['training', 'progress'] });
      void queryClient.invalidateQueries({ queryKey: ['training', 'badges'] });
    },
    onError: (err) => {
      setActionError(
        err instanceof ApiError && err.message ? err.message : t('common.error'),
      );
    },
    onSettled: () => setAdvancing(false),
  });

  function handleAdvance(
    path: TrainingPath,
    challengeId: string,
    outcome: 'attempt' | 'solve' | 'reveal',
  ) {
    setAdvancing(true);
    setActionError(null);
    advanceMutation.mutate({ path, challengeId, outcome });
  }

  async function handleExport(format: 'csv' | 'json') {
    setActionError(null);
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
      setLiveMessage(t('training.exportDone', { format }));
    } catch (err) {
      setActionError(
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
      <div>
        <h1 className="page-heading">{t('board.notFound')}</h1>
        <Link to="/" className="btn">
          {t('board.backToHome')}
        </Link>
      </div>
    );
  }

  if (!event) {
    return <p>{t('common.loading')}</p>;
  }

  return (
    <div>
      <div className="modal-header" style={{ marginBottom: '0.5rem' }}>
        <div>
          <h1 className="page-heading" style={{ marginBottom: 0 }}>
            {t('training.heading')} — {event.name}
          </h1>
          <p className="page-subheading" style={{ marginBottom: 0 }}>
            {t('training.subheading')}
          </p>
        </div>
        <nav className="app-nav" aria-label={t('training.heading')}>
          <Link to={`/events/${event.slug}`} className="btn btn-small">
            {t('training.backToEvent')}
          </Link>
        </nav>
      </div>

      {/* XP/배지 변화 알림 — NFR-4 aria-live */}
      <div aria-live="polite" data-testid="training-live-status" className="visually-hidden">
        {liveMessage ?? ''}
      </div>
      {actionError && (
        <p className="form-error" role="alert" data-testid="training-action-error">
          {actionError}
        </p>
      )}

      {progress && (
        <section aria-labelledby="training-level-heading">
          <h2 id="training-level-heading" className="section-heading">
            {t('training.levelHeading')}
          </h2>
          <div className="challenge-card" data-testid="training-level-card">
            <p style={{ margin: 0 }} data-testid="training-level-name">
              {t(`training.level.${progress.level.name}`)}{' '}
              <span className="chip">
                {t('training.levelNumber', { level: progress.level.level })}
              </span>
              <span className="chip" style={{ marginLeft: '0.25rem' }}>
                {t('training.xpTotal', { xp: progress.xpTotal })}
              </span>
            </p>
            <div
              role="progressbar"
              aria-valuenow={progress.level.progressPercent}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={t('training.levelProgressLabel')}
              data-testid="training-level-progress"
              style={{
                background: 'rgba(127,127,127,0.2)',
                borderRadius: '4px',
                height: '8px',
                marginTop: '0.5rem',
              }}
            >
              <div
                data-testid="training-level-progress-bar"
                style={{
                  width: `${progress.level.progressPercent}%`,
                  background: 'currentColor',
                  borderRadius: '4px',
                  height: '100%',
                }}
              />
            </div>
            {progress.level.nextXp !== null && (
              <p className="challenge-meta" style={{ marginBottom: 0 }} data-testid="training-next-level">
                {t('training.nextLevel', {
                  xp: progress.level.nextXp,
                  percent: progress.level.progressPercent,
                })}
              </p>
            )}
          </div>
        </section>
      )}

      <section aria-labelledby="training-paths-heading">
        <h2 id="training-paths-heading" className="section-heading">
          {t('training.pathsHeading')}
        </h2>

        {pathsQuery.isPending && <p>{t('common.loading')}</p>}
        {pathsQuery.isError && <p className="form-error">{t('common.error')}</p>}
        {pathsQuery.isSuccess && paths.length === 0 && (
          <p className="empty-state">{t('training.pathsEmpty')}</p>
        )}

        <ul className="challenge-grid" style={{ listStyle: 'none', padding: 0 }}>
          {paths.map((path) => (
            <li key={path.slug}>
              <TrainingPathCard
                path={path}
                rows={rowsByPath.get(path.slug) ?? []}
                onAdvance={handleAdvance}
                advancing={advancing}
                canAct={user != null}
              />
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="training-badges-heading">
        <h2 id="training-badges-heading" className="section-heading">
          {t('training.badgesHeading')}
        </h2>
        {badgesQuery.isPending && <p>{t('common.loading')}</p>}
        {badgesQuery.isSuccess && (
          <BadgeShelf
            catalog={badges?.badges ?? []}
            earned={progress ? progress.badges : (badges?.earned ?? [])}
          />
        )}
      </section>

      {canExport && (
        <section aria-labelledby="training-export-heading">
          <h2 id="training-export-heading" className="section-heading">
            {t('training.exportHeading')}
          </h2>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button
              type="button"
              className="btn btn-small"
              data-testid="training-export-csv"
              onClick={() => void handleExport('csv')}
            >
              {t('training.exportCsv')}
            </button>
            <button
              type="button"
              className="btn btn-small"
              data-testid="training-export-json"
              onClick={() => void handleExport('json')}
            >
              {t('training.exportJson')}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}