/**
 * 통계 대시보드 (FR-O3) — 운영 대시보드: 제출 강도, 문제별 풀이율, 카테고리 분포.
 *
 * GET /events/:slug/stats 로 통계를 조회한다. 차트 라이브러리 대신 기존
 * 테이블 스타일 + 인라인 막대(div)로 단순하고 접근성 좋게 표시한다 (막대는
 * 보강 시각화 — 수치는 텍스트로 병기).
 *
 * 접근성(NFR-4): 테이블에 aria-label, 갱신 버튼, 데이터 영역 aria-live.
 * i18n(NFR-5): 모든 문자열은 t('ops.stats.*') 키.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { adminApi } from '../api/adminClient';
import { useI18n } from '../i18n';

export interface StatsDashboardProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 비율을 백분율 문자열로 — 0~1 비율 또는 0~100 백분율을 모두 허용 */
function formatPercent(rate: number): string {
  const pct = rate <= 1 ? rate * 100 : rate;
  return `${Math.round(pct)}%`;
}

/** 막대 폭(%) — 값/최대값, 최대값 0이면 0 */
function barWidth(value: number, max: number): number {
  if (max <= 0) return 0;
  return Math.max(2, Math.round((value / max) * 100));
}

function Bar({ percent }: { percent: number }) {
  return (
    <div
      aria-hidden="true"
      style={{
        background: 'var(--accent)',
        height: '8px',
        width: `${percent}%`,
        minWidth: '2px',
        borderRadius: '4px',
      }}
    />
  );
}

/** 통계 대시보드 섹션 — AdminPage에 임베드된다 */
export function StatsDashboard({ slug }: StatsDashboardProps) {
  const { t } = useI18n();

  const statsQuery = useQuery({
    queryKey: ['stats', slug],
    queryFn: () => adminApi.getStats(slug),
    enabled: slug.length > 0,
  });

  // 수동 갱신 완료 알림 — 섹션 전체 aria-live(5초 낭독) 대신 변경 이벤트만 (P2)
  const [refreshAnnouncement, setRefreshAnnouncement] = useState('');

  const stats = statsQuery.data;
  // 막대 폭 기준 최대값 — 행 맵 안에서 매번 계산하지 않고 1회 계산한다
  const maxIntensity = stats
    ? Math.max(...stats.submissionIntensity.map((p) => p.count), 0)
    : 0;
  const maxCategoryChallenges = stats
    ? Math.max(...stats.categoryDistribution.map((r) => r.challengeCount), 0)
    : 0;

  return (
    <section className="card" aria-labelledby="stats-dashboard-heading">
      <div className="modal-header" style={{ marginBottom: '0.5rem' }}>
        <h2 id="stats-dashboard-heading" className="section-heading" style={{ margin: 0 }}>
          {t('ops.stats.heading')}
        </h2>
        <button
          type="button"
          className="btn btn-small"
          onClick={() => {
            void statsQuery.refetch().then((result) => {
              if (result.isSuccess) setRefreshAnnouncement(t('ops.stats.refreshDone'));
            });
          }}
          disabled={statsQuery.isFetching}
        >
          {t('ops.stats.refresh')}
        </button>
      </div>

      {/* 갱신 완료 알림 (스크린리더) */}
      <p role="status" aria-live="polite" className="visually-hidden" style={{ margin: 0 }}>
        {refreshAnnouncement}
      </p>

      {statsQuery.isPending && <p>{t('common.loading')}</p>}
      {statsQuery.isError && <p className="form-error">{t('ops.stats.loadError')}</p>}

      {statsQuery.isSuccess && !stats && (
        <p className="empty-state">{t('ops.stats.empty')}</p>
      )}

      {stats && (
        <div>
          {/* 제출 강도 (시간 버킷) */}
          <h3 className="section-heading">{t('ops.stats.submissionIntensity')}</h3>
          {stats.submissionIntensity.length === 0 ? (
            <p className="empty-state">{t('ops.stats.empty')}</p>
          ) : (
            <table className="leaderboard-table" aria-label={t('ops.stats.submissionIntensity')}>
              <thead>
                <tr>
                  <th scope="col">{t('ops.stats.columnBucket')}</th>
                  <th scope="col" className="num">{t('ops.stats.columnCount')}</th>
                  <th scope="col">{t('ops.stats.columnDistribution')}</th>
                </tr>
              </thead>
              <tbody>
                {stats.submissionIntensity.map((point) => (
                  <tr key={point.bucket}>
                    <td>{point.bucket}</td>
                    <td className="num">{point.count}</td>
                    <td style={{ minWidth: '120px' }}>
                      <Bar percent={barWidth(point.count, maxIntensity)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {/* 문제별 풀이율 */}
          <h3 className="section-heading" style={{ marginTop: '1rem' }}>
            {t('ops.stats.solveRateByChallenge')} —{' '}
            {t('ops.stats.solveRateOverall')}: {formatPercent(stats.solveRate.overall)}
          </h3>
          {stats.solveRate.byChallenge.length === 0 ? (
            <p className="empty-state">{t('ops.stats.empty')}</p>
          ) : (
            <table className="leaderboard-table" aria-label={t('ops.stats.solveRateByChallenge')}>
              <thead>
                <tr>
                  <th scope="col">{t('ops.stats.columnChallenge')}</th>
                  <th scope="col" className="num">{t('ops.stats.columnAttempts')}</th>
                  <th scope="col" className="num">{t('ops.stats.columnSolves')}</th>
                  <th scope="col" className="num">{t('ops.stats.columnRate')}</th>
                </tr>
              </thead>
              <tbody>
                {stats.solveRate.byChallenge.map((challenge) => (
                  <tr key={challenge.challengeId}>
                    <td>{challenge.title}</td>
                    <td className="num">{challenge.attempts}</td>
                    <td className="num">{challenge.solves}</td>
                    <td className="num">{formatPercent(challenge.rate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {/* 카테고리 분포 */}
          <h3 className="section-heading" style={{ marginTop: '1rem' }}>
            {t('ops.stats.categoryDistribution')}
          </h3>
          {stats.categoryDistribution.length === 0 ? (
            <p className="empty-state">{t('ops.stats.empty')}</p>
          ) : (
            <table className="leaderboard-table" aria-label={t('ops.stats.categoryDistribution')}>
              <thead>
                <tr>
                  <th scope="col">{t('ops.stats.columnCategory')}</th>
                  <th scope="col" className="num">{t('ops.stats.columnChallengeCount')}</th>
                  <th scope="col" className="num">{t('ops.stats.columnCategorySolveCount')}</th>
                </tr>
              </thead>
              <tbody>
                {stats.categoryDistribution.map((row) => (
                  <tr key={row.category}>
                    <td>{row.category}</td>
                    <td className="num">{row.challengeCount}</td>
                    <td className="num">
                      {row.solveCount}
                      <div style={{ marginTop: '0.25rem', minWidth: '80px' }}>
                        <Bar percent={barWidth(row.solveCount, maxCategoryChallenges)} />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}

export default StatsDashboard;