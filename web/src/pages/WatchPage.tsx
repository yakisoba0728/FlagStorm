import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import { useEventSocket } from '../hooks/useEventSocket';
import { LeaderboardTable } from '../components/LeaderboardTable';
import { LiveFeed } from '../components/LiveFeed';

/**
 * 관전 화면 (FR-K6, 공개 — 비로그인 접근 가능):
 * 공개 리더보드 + 실시간 피드.
 */
export default function WatchPage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();

  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
  });

  const lbQuery = useQuery({
    queryKey: ['leaderboard', slug],
    queryFn: () => api.getLeaderboard(slug),
    enabled: slug.length > 0,
    refetchInterval: 5000,
  });

  const socket = useEventSocket(slug);

  const useSocketData = socket.connected && socket.leaderboard !== null;
  const entries = useSocketData ? (socket.leaderboard ?? []) : (lbQuery.data?.entries ?? []);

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

  return (
    <div>
      <h1 className="page-heading">{t('watch.heading')}</h1>
      <p className="page-subheading">
        {t('watch.subheading')}
        {eventQuery.data ? ` — ${eventQuery.data.name}` : ''}
      </p>

      <div className="watch-layout">
        <section aria-labelledby="watch-leaderboard-heading">
          <h2 id="watch-leaderboard-heading" className="section-heading" style={{ marginTop: 0 }}>
            {t('watch.publicLeaderboard')}
          </h2>
          {(useSocketData || lbQuery.isSuccess) && (
            <LeaderboardTable
              entries={entries}
              modes={eventQuery.data?.modes ?? []}
            />
          )}
          {lbQuery.isPending && !useSocketData && <p>{t('common.loading')}</p>}
        </section>

        <section aria-labelledby="watch-feed-heading">
          <h2 id="watch-feed-heading" className="section-heading" style={{ marginTop: 0 }}>
            {t('watch.liveFeed')}
            <span className={`lb-status${socket.connected ? ' lb-status-connected' : ''}`} style={{ marginLeft: '0.5rem' }}>
              <span className="dot" aria-hidden="true" />
              {socket.connected ? t('leaderboard.live') : t('leaderboard.polling')}
            </span>
          </h2>
          <LiveFeed items={socket.feed} />
        </section>
      </div>
    </div>
  );
}