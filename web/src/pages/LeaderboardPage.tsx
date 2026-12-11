import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { phasesApi } from '../api/phasesClient';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { useEventSocket } from '../hooks/useEventSocket';
import { LeaderboardTable } from '../components/leaderboard/LeaderboardTable';
import { Badge } from '../components/ui/badge';
import { buttonVariants } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { ErrorState, Skeleton } from '../components/ui/feedback';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { cn } from '../lib/utils';

/**
 * 실시간 리더보드 (UX-4): WS 연결 시 실시간 갱신, 불가 시 폴백.
 * 내 팀 행 하이라이트 + 내 팀 순위 변경을 aria-live로 알림.
 *
 * M4 (T8): 하이브리드 페이즈 탭 (FR-H4) — 상단 탭에서 통합/페이즈별 뷰 전환.
 * Radix Tabs의 키보드 탐색(화살표 키, NFR-4)을 사용하고, 뷰 전환 알림은
 * 별도 aria-live 영역으로 보낸다.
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

  const socket = useEventSocket(slug, { token });
  const useSocketData = socket.connected && socket.leaderboard !== null;

  const lbQuery = useQuery({
    queryKey: ['leaderboard', slug],
    queryFn: () => api.getLeaderboard(slug),
    enabled: slug.length > 0,
    // WS 연결 중에는 저빈도 폴링으로 축소 (M3) — myTeam 순위 알림/하이라이트
    // 소스는 REST이므로 완전 정지 대신 30초 유지. WS 불가 시 5초 폴백 (FR-R3).
    refetchInterval: useSocketData ? 30_000 : 5_000,
  });

  // M4: 페이즈 목록 (하이브리드 이벤트 — 페이즈 탭 렌더링)
  const phasesQuery = useQuery({
    queryKey: ['phases', slug],
    queryFn: () => phasesApi.listPhases(slug),
    enabled: slug.length > 0,
    refetchInterval: 30_000,
  });
  /** 선택된 페이즈 탭 — null이면 통합 리더보드 */
  const [activePhaseId, setActivePhaseId] = useState<string | null>(null);

  // M4: 페이즈별 리더보드 (선택 페이즈일 때만 조회 — 폴링 갱신)
  const phaseLbQuery = useQuery({
    queryKey: ['phaseLeaderboard', slug, activePhaseId],
    queryFn: () => phasesApi.getPhaseLeaderboard(slug, activePhaseId!),
    enabled: slug.length > 0 && activePhaseId !== null,
    refetchInterval: 5_000,
  });

  const phases = phasesQuery.data ?? [];
  const activePhase = phases.find((p) => p.id === activePhaseId) ?? null;

  // 페이즈 뷰: 페이즈 리더보드 응답; 통합 뷰: 기존 WS/REST 경로
  const entries = activePhase
    ? (phaseLbQuery.data?.entries ?? [])
    : useSocketData
      ? (socket.leaderboard ?? [])
      : (lbQuery.data?.entries ?? []);
  // 내 팀은 REST 응답(myTeam) 기준 — WS 스냅샷에는 내 팀 식별자가 없음
  const myTeamId = activePhase
    ? (phaseLbQuery.data?.myTeam?.teamId ?? null)
    : (lbQuery.data?.myTeam?.teamId ?? null);

  // 내 팀 순위 변경 추적 → aria-live 알림.
  // 순위는 REST myTeam 단일 소스 기준 (L7 — WS/REST 소스 혼용으로 인한
  // 거짓 순위 변경 알림 방지). WS 스냅샷의 순위와 시차 존재 가능.
  const [rankAnnouncement, setRankAnnouncement] = useState('');
  const prevRankRef = useRef<number | null>(null);
  const myRank = lbQuery.data?.myTeam?.rank ?? null;

  useEffect(() => {
    if (myRank == null) return;
    if (prevRankRef.current !== null && prevRankRef.current !== myRank) {
      setRankAnnouncement(t('leaderboard.myTeamRankChanged', { rank: myRank }));
    }
    prevRankRef.current = myRank;
  }, [myRank, t]);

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

  const eventName = eventQuery.data?.name;

  function renderPanel() {
    const loading = activePhase
      ? phaseLbQuery.isPending
      : lbQuery.isPending && !useSocketData;
    const error = activePhase
      ? phaseLbQuery.isError
      : lbQuery.isError && !useSocketData;
    const ready = activePhase
      ? phaseLbQuery.isSuccess
      : useSocketData || lbQuery.isSuccess;

    if (loading) {
      return (
        <Card className="p-4">
          <Skeleton className="h-5 w-full" />
          <Skeleton className="mt-3 h-5 w-5/6" />
          <Skeleton className="mt-3 h-5 w-4/6" />
        </Card>
      );
    }
    if (error) {
      return (
        <ErrorState
          message={t('common.error')}
          onRetry={() =>
            void (activePhase ? phaseLbQuery.refetch() : lbQuery.refetch())
          }
        />
      );
    }
    if (ready) {
      return (
        <LeaderboardTable
          entries={entries}
          myTeamId={myTeamId}
          modes={
            activePhase ? [activePhase.mode] : (eventQuery.data?.modes ?? [])
          }
        />
      );
    }
    return null;
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-fg">
            {t('leaderboard.heading')}
            {eventName ? ` — ${eventName}` : ''}
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted">
            <span className="inline-flex items-center gap-1.5">
              <span
                className={cn(
                  'h-2 w-2 rounded-full',
                  useSocketData ? 'animate-pulse bg-success' : 'bg-warning',
                )}
                aria-hidden
              />
              {useSocketData ? t('leaderboard.live') : t('leaderboard.polling')}
            </span>
            {lbQuery.data?.updatedAt && (
              <span>
                {t('leaderboard.updatedAt', {
                  time: new Date(lbQuery.data.updatedAt).toLocaleTimeString(),
                })}
              </span>
            )}
          </div>
        </div>
        <Link
          to={`/events/${slug}`}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
        >
          {t('board.heading')}
        </Link>
      </div>

      {/* 내 팀 순위 변경 알림 (NFR-4 aria-live) */}
      <div role="status" aria-live="polite" className="sr-only">
        {rankAnnouncement}
      </div>

      {/* M4 (T8): 페이즈 탭 (FR-H4) — 통합 | 페이즈별, Radix Tabs 화살표 키
          내비게이션(NFR-4). 뷰 전환 알림은 aria-live 영역으로 보낸다. */}
      {phases.length > 0 && (
        <div role="status" aria-live="polite" className="sr-only">
          {activePhase
            ? t('leaderboard.phaseViewAnnounce', { name: activePhase.name })
            : t('leaderboard.overallViewAnnounce')}
        </div>
      )}

      {phases.length > 0 ? (
        <Tabs
          value={activePhaseId ?? 'overall'}
          onValueChange={(value) =>
            setActivePhaseId(value === 'overall' ? null : value)
          }
        >
          <TabsList aria-label={t('leaderboard.phaseTabs')}>
            <TabsTrigger value="overall">{t('leaderboard.tabOverall')}</TabsTrigger>
            {phases.map((phase) => (
              <TabsTrigger key={phase.id} value={phase.id} className="gap-1.5">
                {phase.name}
                {phase.status === 'active' && (
                  <Badge variant="success" className="px-1.5 py-0 text-[10px]">
                    {t('leaderboard.phaseActiveBadge')}
                  </Badge>
                )}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value={activePhaseId ?? 'overall'}>{renderPanel()}</TabsContent>
        </Tabs>
      ) : (
        renderPanel()
      )}
    </div>
  );
}