import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Crown } from 'lucide-react';
import { api, ApiError } from '../api/client';
import {
  hillsApi,
  type CaptureHillResponse,
  type HillWithState,
} from '../api/hillsClient';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { useEventSocket } from '../hooks/useEventSocket';
import {
  eventStatusLabelKey,
  isActionableStatus,
} from '../components/eventStatus';
import { KingOfTheHillCard } from '../components/koth/HillCard';
import { KingOfTheHillCaptureStatus } from '../components/koth/CaptureStatus';
import { LeaderboardTable } from '../components/leaderboard/LeaderboardTable';
import { Badge, type BadgeProps } from '../components/ui/badge';
import { buttonVariants } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/feedback';
import { cn } from '../lib/utils';

/** 대회 상태 → 배지 variant (의미 색 일관성 — HomePage와 동일 매핑) */
const STATUS_VARIANT: Record<string, NonNullable<BadgeProps['variant']>> = {
  draft: 'outline',
  published: 'accent',
  live: 'success',
  scoring: 'warning',
  finished: 'muted',
  archived: 'muted',
};

/**
 * King of the Hill 모드 화면 — 언덕 상태 보드 + 캡처 액션 + KoTH 리더보드.
 *
 * 실시간성: 리더보드/피드는 기존 WS 채널(leaderboard+feed)로 수신하고,
 * 언덕 소유권 변경은 WS 푸시 채널이 없어 10초 폴링으로 갱신한다
 * (캡처 직후에는 즉시 refetch). 폴백으로 REST 리더보드를 병행 조회한다.
 *
 * 라우트: /events/:slug/king-of-the-hill (App.tsx 와이어링).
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

  const socket = useEventSocket(slug, { token });
  const useSocketData = socket.connected && socket.leaderboard !== null;

  const lbQuery = useQuery({
    queryKey: ['leaderboard', slug],
    queryFn: () => api.getLeaderboard(slug),
    enabled: slug.length > 0,
    // WS 연결 중에는 폴링 중단 (M3) — WS 불가 환경에서만 15초 폴백
    // (내 팀 하이라이트용 myTeam은 마지막 REST 응답으로 유지 — 팀 구성은
    // 드물게 변경됨). 언덕 소유권은 WS 푸시 없어 hillsQuery 10초 유지.
    refetchInterval: useSocketData ? false : 15_000,
  });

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

  if (eventQuery.isError) {
    return (
      <div className="flex flex-col items-start gap-4">
        <h1 className="text-2xl font-semibold tracking-tight text-fg">
          {t('board.notFound')}
        </h1>
        <Link to="/" className={cn(buttonVariants({ variant: 'outline' }))}>
          {t('board.backToHome')}
        </Link>
      </div>
    );
  }

  if (!event) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-8 w-72" />
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Card key={i} className="p-4">
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="mt-3 h-4 w-1/2" />
              <Skeleton className="mt-4 h-9 w-full" />
            </Card>
          ))}
        </div>
      </div>
    );
  }

  // 이벤트 상태 반사 (리뷰 MEDIUM): live/published에서만 캡처 액션 허용 —
  // 서버 게이트(hills.ts isSubmittableStatus)와 동일 조건
  const actionsEnabled = isActionableStatus(event.status);
  const statusLabel = t(eventStatusLabelKey(event.status));
  const hills = hillsQuery.data ?? [];
  // WS 리더보드가 있으면 우선, 없으면 REST 폴백 (LeaderboardPage와 동일)
  const entries = useSocketData ? (socket.leaderboard ?? []) : (lbQuery.data?.entries ?? []);
  const myTeamId = lbQuery.data?.myTeam?.teamId ?? null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-fg">
            {t('koth.heading')} — {event.name}
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs text-muted">
              <span
                className={cn(
                  'h-2 w-2 rounded-full',
                  useSocketData ? 'animate-pulse bg-success' : 'bg-warning',
                )}
                aria-hidden
              />
              {useSocketData ? t('leaderboard.live') : t('leaderboard.polling')}
            </span>
            <Badge variant={STATUS_VARIANT[event.status] ?? 'outline'}>
              {statusLabel}
            </Badge>
          </div>
        </div>
        <nav aria-label={t('koth.heading')}>
          <Link
            to={`/events/${event.slug}`}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
          >
            {t('koth.backToEvent')}
          </Link>
        </nav>
      </div>

      {!actionsEnabled && (
        <p className="text-sm text-muted" role="status">
          {t('koth.actionsDisabled', { status: statusLabel })}
        </p>
      )}

      {/* 언덕 보드 — 점령 중/보유 팀/다음 전환 예약 상태 카드 */}
      <section aria-labelledby="koth-hills-heading">
        <h2
          id="koth-hills-heading"
          className="text-lg font-semibold tracking-tight text-fg"
        >
          {t('koth.hillsHeading')}
        </h2>

        <div className="mt-3">
          {hillsQuery.isPending && (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <Card key={i} className="p-4">
                  <Skeleton className="h-5 w-2/3" />
                  <Skeleton className="mt-3 h-4 w-1/2" />
                  <Skeleton className="mt-4 h-9 w-full" />
                </Card>
              ))}
            </div>
          )}
          {hillsQuery.isError && (
            <ErrorState
              message={t('common.error')}
              onRetry={() => void hillsQuery.refetch()}
            />
          )}
          {hillsQuery.isSuccess && hills.length === 0 && (
            <EmptyState icon={Crown} title={t('koth.empty')} />
          )}
          {hillsQuery.isSuccess && hills.length > 0 && (
            <ul className="grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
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
          )}
        </div>
      </section>

      <KingOfTheHillCaptureStatus
        result={lastCapture}
        loading={capturingHillId !== null}
        error={captureError}
      />

      {/* KoTH 리더보드 */}
      <section aria-labelledby="koth-lb-heading">
        <h2
          id="koth-lb-heading"
          className="text-lg font-semibold tracking-tight text-fg"
        >
          {t('koth.leaderboardHeading')}
        </h2>
        <div className="mt-3">
          {lbQuery.isPending && !useSocketData && (
            <Card className="p-4">
              <Skeleton className="h-5 w-full" />
              <Skeleton className="mt-3 h-5 w-5/6" />
            </Card>
          )}
          {lbQuery.isError && !useSocketData && (
            <ErrorState
              message={t('common.error')}
              onRetry={() => void lbQuery.refetch()}
            />
          )}
          {(useSocketData || lbQuery.isSuccess) && (
            <LeaderboardTable
              entries={entries}
              myTeamId={myTeamId}
              modes={event.modes}
            />
          )}
        </div>
      </section>
    </div>
  );
}