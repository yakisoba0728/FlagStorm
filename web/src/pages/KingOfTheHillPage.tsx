import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import {
  hillsApi,
  type CaptureHillResponse,
  type HillWithState,
} from '../api/hillsClient';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { useEventSocket } from '../hooks/useEventSocket';
import { LeaderboardTable } from '../components/LeaderboardTable';
import { KingOfTheHillCard } from '../components/KingOfTheHillCard';
import { KingOfTheHillCaptureStatus } from '../components/KingOfTheHillCaptureStatus';

/** 이벤트 상태 배지 스타일 (EventBoardPage와 동일 매핑) */
const STATUS_BADGE_CLASS: Record<string, string> = {
  draft: 'badge badge-draft',
  published: 'badge',
  live: 'badge badge-live',
  scoring: 'badge badge-live',
  finished: 'badge badge-finished',
  archived: 'badge badge-archived',
};

/** 서버 액션 게이트(hills.ts isSubmittableStatus)와 동일 — live/published만 캡처 허용 */
function isActionableStatus(status: string): boolean {
  return status === 'live' || status === 'published';
}

/**
 * King of the Hill 모드 화면 — 언덕 상태 보드 + 캡처 액션 + KoTH 리더보드.
 *
 * 실시간성: 리더보드/피드는 기존 WS 채널(leaderboard+feed)로 수신하고,
 * 언덕 소유권 변경은 WS 푸시 채널이 없어 10초 폴링으로 갱신한다
 * (캡처 직후에는 즉시 refetch). 폴백으로 REST 리더보드를 병행 조회한다.
 *
 * 라우트: /events/:slug/king-of-the-hill (App.tsx 와이어링 대상 — 보고 참조).
 */
export default function KingOfTheHillPage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const { user, token } = useAuth();

  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
    // 이벤트 상태 반사 (리뷰 MEDIUM #3): 페이지 진입 시 항상 최신 상태 조회 —
    // 보드 페이지에서 상태 전이 후 staleTime 캐시로 낡은 상태가 표시되는 것 방지
    refetchOnMount: 'always',
  });

  const hillsQuery = useQuery({
    queryKey: ['hills', slug],
    queryFn: () => hillsApi.listHills(slug),
    enabled: slug.length > 0,
    // 소유권 변경 WS 푸시 없음 — 폴링으로 라이브 보드 유지
    refetchInterval: 10_000,
  });

  const lbQuery = useQuery({
    queryKey: ['leaderboard', slug],
    queryFn: () => api.getLeaderboard(slug),
    enabled: slug.length > 0,
    // WS 불가 환경 폴백 (LeaderboardPage와 동일 전략)
    refetchInterval: 15_000,
  });

  const socket = useEventSocket(slug, { token });

  const [lastCapture, setLastCapture] = useState<CaptureHillResponse | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [capturingHillId, setCapturingHillId] = useState<string | null>(null);

  async function handleCapture(hill: HillWithState, flag?: string) {
    setCapturingHillId(hill.id);
    setCaptureError(null);
    try {
      const result = await hillsApi.captureHill(
        slug,
        hill.id,
        flag !== undefined ? { flag } : {},
      );
      setLastCapture(result);
      // 캡처 직후 소유권/리더보드 즉시 갱신 (폴링 주기 대기 불필요)
      await Promise.all([hillsQuery.refetch(), lbQuery.refetch()]);
    } catch (err) {
      setCaptureError(
        err instanceof ApiError && err.message ? err.message : t('common.error'),
      );
    } finally {
      setCapturingHillId(null);
    }
  }

  const event = eventQuery.data;
  const hills = hillsQuery.data ?? [];
  // WS 리더보드가 있으면 우선, 없으면 REST 폴백 (LeaderboardPage와 동일)
  const useSocketData = socket.connected && socket.leaderboard !== null;
  const entries = useSocketData ? (socket.leaderboard ?? []) : (lbQuery.data?.entries ?? []);
  const myTeamId = lbQuery.data?.myTeam?.teamId ?? null;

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

  // 이벤트 상태 반사 (리뷰 MEDIUM): live/published에서만 캡처 액션 허용 —
  // 서버 게이트(hills.ts isSubmittableStatus)와 동일 조건
  const actionsEnabled = isActionableStatus(event.status);
  const statusLabel = t(
    `home.status${event.status.charAt(0).toUpperCase()}${event.status.slice(1)}`,
  );

  return (
    <div>
      <div className="modal-header" style={{ marginBottom: '0.5rem' }}>
        <div>
          <h1 className="page-heading" style={{ marginBottom: 0 }}>
            {t('koth.heading')} — {event.name}
          </h1>
          <p className="page-subheading" style={{ marginBottom: 0 }}>
            <span className={`lb-status${useSocketData ? ' lb-status-connected' : ''}`}>
              <span className="dot" aria-hidden="true" />
              {useSocketData ? t('leaderboard.live') : t('leaderboard.polling')}
            </span>
            <span
              className={STATUS_BADGE_CLASS[event.status] ?? 'badge'}
              style={{ marginLeft: '0.4rem' }}
            >
              {statusLabel}
            </span>
          </p>
        </div>
        <nav className="app-nav" aria-label={t('koth.heading')}>
          <Link to={`/events/${event.slug}`} className="btn btn-small">
            {t('koth.backToEvent')}
          </Link>
        </nav>
      </div>

      {!actionsEnabled && (
        <p className="page-subheading" role="status">
          {t('koth.actionsDisabled', { status: statusLabel })}
        </p>
      )}

      <section aria-labelledby="koth-hills-heading">
        <h2 id="koth-hills-heading" className="section-heading">
          {t('koth.hillsHeading')}
        </h2>

        {hillsQuery.isPending && <p>{t('common.loading')}</p>}
        {hillsQuery.isError && <p className="form-error">{t('common.error')}</p>}
        {hillsQuery.isSuccess && hills.length === 0 && (
          <p className="empty-state">{t('koth.empty')}</p>
        )}

        <ul className="challenge-grid">
          {hills.map((hill) => (
            <li key={hill.id}>
              <KingOfTheHillCard
                hill={hill}
                onCapture={handleCapture}
                capturing={capturingHillId === hill.id}
                canCapture={user != null}
                actionsDisabled={!actionsEnabled}
              />
            </li>
          ))}
        </ul>
      </section>

      <KingOfTheHillCaptureStatus
        result={lastCapture}
        loading={capturingHillId !== null}
        error={captureError}
      />

      <section aria-labelledby="koth-lb-heading">
        <h2 id="koth-lb-heading" className="section-heading">
          {t('koth.leaderboardHeading')}
        </h2>
        {lbQuery.isPending && !useSocketData && <p>{t('common.loading')}</p>}
        {lbQuery.isError && !useSocketData && (
          <p className="form-error">{t('common.error')}</p>
        )}
        {(useSocketData || lbQuery.isSuccess) && (
          <LeaderboardTable
            entries={entries}
            myTeamId={myTeamId}
            modes={event.modes}
          />
        )}
      </section>
    </div>
  );
}