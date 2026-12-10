import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { useEventSocket } from '../hooks/useEventSocket';
import { LeaderboardTable } from '../components/LeaderboardTable';

/**
 * 실시간 리더보드 (UX-4): WS 연결 시 실시간 갱신, 불가 시 5초 폴백.
 * 내 팀 행 하이라이트 + 내 팀 순위 변경을 aria-live로 알림.
 */
export default function LeaderboardPage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const { token } = useAuth();

  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
  });

  const lbQuery = useQuery({
    queryKey: ['leaderboard', slug],
    queryFn: () => api.getLeaderboard(slug),
    enabled: slug.length > 0,
    // WS 불가 환경 폴백 (FR-R3 성격의 읽기 폴백)
    refetchInterval: 5000,
  });

  const socket = useEventSocket(slug, { token });

  // WS 리더보드가 있으면 우선, 없으면 REST 폴백 데이터
  const useSocketData = socket.connected && socket.leaderboard !== null;
  const entries = useSocketData ? (socket.leaderboard ?? []) : (lbQuery.data?.entries ?? []);
  // 내 팀은 REST 응답(myTeam) 기준 — WS 스냅샷에는 내 팀 식별자가 없음
  const myTeamId = lbQuery.data?.myTeam?.teamId ?? null;

  // 내 팀 순위 변경 추적 → aria-live 알림
  const [rankAnnouncement, setRankAnnouncement] = useState('');
  const prevRankRef = useRef<number | null>(null);
  const myRank =
    lbQuery.data?.myTeam?.rank ??
    (myTeamId ? (entries.find((e) => e.teamId === myTeamId)?.rank ?? null) : null);

  useEffect(() => {
    if (myRank == null) return;
    if (prevRankRef.current !== null && prevRankRef.current !== myRank) {
      setRankAnnouncement(t('leaderboard.myTeamRankChanged', { rank: myRank }));
    }
    prevRankRef.current = myRank;
  }, [myRank, t]);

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
      <div className="modal-header" style={{ marginBottom: '0.5rem' }}>
        <div>
          <h1 className="page-heading" style={{ marginBottom: 0 }}>
            {t('leaderboard.heading')}
            {eventQuery.data ? ` — ${eventQuery.data.name}` : ''}
          </h1>
          <p className="page-subheading" style={{ marginBottom: 0 }}>
            <span className={`lb-status${useSocketData ? ' lb-status-connected' : ''}`}>
              <span className="dot" aria-hidden="true" />
              {useSocketData ? t('leaderboard.live') : t('leaderboard.polling')}
            </span>
            {lbQuery.data?.updatedAt && (
              <>
                {' · '}
                {t('leaderboard.updatedAt', {
                  time: new Date(lbQuery.data.updatedAt).toLocaleTimeString(),
                })}
              </>
            )}
          </p>
        </div>
        <Link to={`/events/${slug}`} className="btn btn-small">
          {t('board.heading')}
        </Link>
      </div>

      {/* 내 팀 순위 변경 알림 (NFR-4 aria-live) */}
      <div role="status" aria-live="polite" className="visually-hidden">
        {rankAnnouncement}
      </div>

      {lbQuery.isPending && !useSocketData && <p>{t('common.loading')}</p>}

      {lbQuery.isError && !useSocketData && (
        <p className="form-error">{t('common.error')}</p>
      )}

      {(useSocketData || lbQuery.isSuccess) && (
        <LeaderboardTable
          entries={entries}
          myTeamId={myTeamId}
          modes={eventQuery.data?.modes ?? []}
        />
      )}
    </div>
  );
}