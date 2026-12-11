/**
 * 통계 대시보드 (FR-O3) — 제출 강도 / 문제별 풀이율 / 카테고리 분포.
 *
 * GET /events/:slug/stats. 차트 라이브러리 대신 테이블 + 인라인 막대(보강
 * 시각화 — 수치는 텍스트로 병기)로 단순하고 접근성 좋게 표시한다.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { adminApi } from '../../api/adminClient';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { EmptyState, ErrorState, Separator, Skeleton } from '../ui/feedback';
import { tdClass, thClass, trClass } from './adminClasses';

/** 비율을 백분율 문자열로 — 0~1 비율 또는 0~100 백분율을 모두 허용 */
function formatPercent(rate: number): string {
  const pct = rate <= 1 ? rate * 100 : rate;
  return `${Math.round(pct)}%`;
}

/** 막대 폭(%) — 값/최대값, 최대값 0이면 0 (최소 2%로 가시성 보장) */
function barWidth(value: number, max: number): number {
  if (max <= 0) return 0;
  return Math.max(2, Math.round((value / max) * 100));
}

function Bar({ percent }: { percent: number }) {
  return (
    <div
      aria-hidden="true"
      className="h-2 rounded-full bg-accent"
      style={{ width: `${percent}%`, minWidth: '2px' }}
    />
  );
}

export interface AdminStatsPanelProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 통계 대시보드 패널 — 개요 탭에 임베드된다 */
export function AdminStatsPanel({ slug }: AdminStatsPanelProps) {
  const { t } = useI18n();

  const statsQuery = useQuery({
    queryKey: ['stats', slug],
    queryFn: () => adminApi.getStats(slug),
    enabled: slug.length > 0,
  });

  // 수동 갱신 완료 알림 — 패널 전체 aria-live 낭독 대신 변경 이벤트만 알림
  const [refreshAnnouncement, setRefreshAnnouncement] = useState('');

  const stats = statsQuery.data;
  const maxIntensity = stats
    ? Math.max(...stats.submissionIntensity.map((p) => p.count), 0)
    : 0;
  const maxCategorySolves = stats
    ? Math.max(...stats.categoryDistribution.map((r) => r.solveCount), 0)
    : 0;

  return (
    <Card aria-labelledby="stats-dashboard-heading">
      <CardHeader className="flex-row items-center justify-between gap-3">
        <CardTitle id="stats-dashboard-heading">{t('ops.stats.heading')}</CardTitle>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            void statsQuery.refetch().then((result) => {
              if (result.isSuccess) setRefreshAnnouncement(t('ops.stats.refreshDone'));
            });
          }}
          disabled={statsQuery.isFetching}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden />
          {t('ops.stats.refresh')}
        </Button>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {/* 갱신 완료 알림 (스크린리더) */}
        <p role="status" aria-live="polite" className="sr-only m-0">
          {refreshAnnouncement}
        </p>

        {statsQuery.isPending && (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-24 w-full" />
          </div>
        )}

        {statsQuery.isError && (
          <ErrorState
            message={t('ops.stats.loadError')}
            onRetry={() => void statsQuery.refetch()}
          />
        )}

        {statsQuery.isSuccess && !stats && (
          <EmptyState title={t('ops.stats.empty')} />
        )}

        {stats && (
          <>
            {/* 제출 강도 (시간 버킷) */}
            <section aria-label={t('ops.stats.submissionIntensity')}>
              <h3 className="mb-2 text-sm font-semibold text-fg">
                {t('ops.stats.submissionIntensity')}
              </h3>
              {stats.submissionIntensity.length === 0 ? (
                <p className="text-sm text-muted">{t('ops.stats.empty')}</p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-line">
                  <table className="w-full caption-bottom text-sm">
                    <thead>
                      <tr className="border-b border-line bg-surface-2/50">
                        <th scope="col" className={thClass}>{t('ops.stats.columnBucket')}</th>
                        <th scope="col" className={`${thClass} text-right`}>{t('ops.stats.columnCount')}</th>
                        <th scope="col" className={thClass}>{t('ops.stats.columnDistribution')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.submissionIntensity.map((point) => (
                        <tr key={point.bucket} className={trClass}>
                          <td className={tdClass}>{point.bucket}</td>
                          <td className={`${tdClass} text-right tabular-nums`}>{point.count}</td>
                          <td className={`${tdClass} min-w-30`}>
                            <Bar percent={barWidth(point.count, maxIntensity)} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <Separator />

            {/* 문제별 풀이율 */}
            <section aria-label={t('ops.stats.solveRateByChallenge')}>
              <h3 className="mb-2 text-sm font-semibold text-fg">
                {t('ops.stats.solveRateByChallenge')} —{' '}
                {t('ops.stats.solveRateOverall')}: {formatPercent(stats.solveRate.overall)}
              </h3>
              {stats.solveRate.byChallenge.length === 0 ? (
                <p className="text-sm text-muted">{t('ops.stats.empty')}</p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-line">
                  <table className="w-full caption-bottom text-sm">
                    <thead>
                      <tr className="border-b border-line bg-surface-2/50">
                        <th scope="col" className={thClass}>{t('ops.stats.columnChallenge')}</th>
                        <th scope="col" className={`${thClass} text-right`}>{t('ops.stats.columnAttempts')}</th>
                        <th scope="col" className={`${thClass} text-right`}>{t('ops.stats.columnSolves')}</th>
                        <th scope="col" className={`${thClass} text-right`}>{t('ops.stats.columnRate')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.solveRate.byChallenge.map((challenge) => (
                        <tr key={challenge.challengeId} className={trClass}>
                          <td className={tdClass}>{challenge.title}</td>
                          <td className={`${tdClass} text-right tabular-nums`}>{challenge.attempts}</td>
                          <td className={`${tdClass} text-right tabular-nums`}>{challenge.solves}</td>
                          <td className={`${tdClass} text-right tabular-nums`}>{formatPercent(challenge.rate)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <Separator />

            {/* 카테고리 분포 */}
            <section aria-label={t('ops.stats.categoryDistribution')}>
              <h3 className="mb-2 text-sm font-semibold text-fg">
                {t('ops.stats.categoryDistribution')}
              </h3>
              {stats.categoryDistribution.length === 0 ? (
                <p className="text-sm text-muted">{t('ops.stats.empty')}</p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-line">
                  <table className="w-full caption-bottom text-sm">
                    <thead>
                      <tr className="border-b border-line bg-surface-2/50">
                        <th scope="col" className={thClass}>{t('ops.stats.columnCategory')}</th>
                        <th scope="col" className={`${thClass} text-right`}>{t('ops.stats.columnChallengeCount')}</th>
                        <th scope="col" className={thClass}>{t('ops.stats.columnCategorySolveCount')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.categoryDistribution.map((row) => (
                        <tr key={row.category} className={trClass}>
                          <td className={tdClass}>{row.category}</td>
                          <td className={`${tdClass} text-right tabular-nums`}>{row.challengeCount}</td>
                          <td className={`${tdClass} min-w-25`}>
                            <span className="tabular-nums">{row.solveCount}</span>
                            <div className="mt-1">
                              <Bar percent={barWidth(row.solveCount, maxCategorySolves)} />
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export default AdminStatsPanel;