import { useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { useEventSocket } from '../hooks/useEventSocket';
import { LeaderboardTable } from '../components/LeaderboardTable';
import { LiveFeed } from '../components/LiveFeed';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { ErrorState, Skeleton } from '../components/ui/feedback';

/**
 * 관전 화면 (FR-K6, 공개 — 비로그인 접근 가능):
 * 공개 리더보드 + 실시간 피드.
 *
 * 서버 계약: 읽기 라우트는 비인증 접근 허용(스펙 §3.3/§5 공개 관전 — Stream A와
 * coord됨). WS는 로그인 시 ?token=, 비로그인 관전자는 익명 읽기 연결을 사용한다
 * (Stream C — 익명 WS 허용 coord됨; 미허용 시 폴링으로 동작).
 */
export default function WatchPage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const { t } = useI18n();
  const { token } = useAuth();

  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
  });

  const socket = useEventSocket(slug, { token });
  const useSocketData = socket.connected && socket.leaderboard !== null;

  const lbQuery = useQuery({
    queryKey: ['leaderboard', slug],
    queryFn: () => api.getLeaderboard(slug),
    enabled: slug.length > 0,
    // WS 연결 중에는 폴링 불필요 (M3) — WS 불가 환경에서만 5초 폴백 (FR-R3)
    refetchInterval: useSocketData ? false : 5000,
  });

  const entries = useSocketData ? (socket.leaderboard ?? []) : (lbQuery.data?.entries ?? []);

  // 대회 로드 실패 — 오류 상태 + 홈 복귀 액션
  if (eventQuery.isError) {
    return (
      <div className="flex flex-col gap-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-fg">{t('watch.heading')}</h1>
          <p className="mt-1 text-sm text-muted">{t('watch.subheading')}</p>
        </div>
        <ErrorState message={t('board.notFound')} onRetry={() => void eventQuery.refetch()} />
        <div className="flex justify-center">
          <Button variant="outline" onClick={() => navigate('/')}>
            {t('board.backToHome')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-fg">{t('watch.heading')}</h1>
          <p className="mt-1 text-sm text-muted">
            {t('watch.subheading')}
            {eventQuery.data ? ` — ${eventQuery.data.name}` : ''}
          </p>
        </div>
        {/* 연결 상태 — WS 실시간 vs 폴링 폴백 (FR-R3) */}
        <Badge variant={socket.connected ? 'success' : 'muted'}>
          <span
            className={`h-1.5 w-1.5 rounded-full bg-current ${socket.connected ? 'animate-pulse' : ''}`}
            aria-hidden
          />
          {socket.connected ? t('leaderboard.live') : t('leaderboard.polling')}
        </Badge>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="flex-row items-center justify-between gap-3">
            <CardTitle>{t('watch.publicLeaderboard')}</CardTitle>
          </CardHeader>
          <CardContent>
            {(useSocketData || lbQuery.isSuccess) && (
              <LeaderboardTable entries={entries} modes={eventQuery.data?.modes ?? []} />
            )}
            {lbQuery.isPending && !useSocketData && (
              <div className="flex flex-col gap-2" aria-label={t('common.loading')} role="status">
                {Array.from({ length: 5 }).map((_, i) => (
                  <Skeleton key={i} className="h-9 w-full" />
                ))}
              </div>
            )}
            {/* WS 미연결 + REST 실패 — 빈 섹션 대신 오류 표시 (NFR-4) */}
            {lbQuery.isError && !useSocketData && (
              <ErrorState message={t('common.error')} onRetry={() => void lbQuery.refetch()} />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t('watch.liveFeed')}</CardTitle>
          </CardHeader>
          <CardContent>
            <LiveFeed items={socket.feed} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}