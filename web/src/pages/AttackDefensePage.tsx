import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Server, Swords, Trash2 } from 'lucide-react';
import type { EventStatus } from '@flagstorm/shared';
import { api, ApiError, newIdempotencyKey } from '../api/client';
import { adApi, type AdService, type CreateServiceInput } from '../api/servicesClient';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { useEventSocket } from '../hooks/useEventSocket';
import {
  eventStatusLabelKey,
  isActionableStatus,
} from '../components/eventStatus';
import { LeaderboardTable } from '../components/leaderboard/LeaderboardTable';
import { Badge, type BadgeProps } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/feedback';
import { AdServiceCard } from '../components/ad/AdServiceCard';
import { AdServiceCreateForm } from '../components/ad/AdServiceCreateForm';
import { AdAttackSubmitForm } from '../components/ad/AdAttackSubmitForm';

/** 대회 상태 → 배지 variant (HomePage와 동일 의미 색 매핑) */
const EVENT_STATUS_VARIANT: Record<EventStatus, NonNullable<BadgeProps['variant']>> = {
  draft: 'outline',
  published: 'accent',
  live: 'success',
  scoring: 'warning',
  finished: 'muted',
  archived: 'muted',
};

/**
 * Attack & Defense 모드 페이지 (FR-A6~A9):
 * - 서비스 관리 (목록/생성/재시작/삭제) — AdServiceCard 그리드
 * - 공격 제출 (대상 선택 + 근거) — Dialog 내 AdAttackSubmitForm
 * - 방어 상태 (헬스 인디케이터) — 카드 내 lastCheckOk 기반
 * - A&D 리더보드 (공격/방어 분해 컬럼) — LeaderboardTable (attack_defense 모드)
 *
 * 라우트: /events/:slug/attack-defense (App.tsx에서 등록됨).
 */
export default function AttackDefensePage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const { user, token } = useAuth();
  const queryClient = useQueryClient();

  const [attackOpen, setAttackOpen] = useState(false);
  const [attackTargetId, setAttackTargetId] = useState('');
  const [busyServiceId, setBusyServiceId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [attacking, setAttacking] = useState(false);
  const [deletingService, setDeletingService] = useState<AdService | null>(null);

  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
    // 이벤트 상태 반사: 페이지 진입 시 항상 최신 상태 조회 —
    // 보드 페이지에서 상태 전이 후 staleTime 캐시로 낡은 상태가 표시되는 것 방지
    refetchOnMount: 'always',
  });

  const servicesQuery = useQuery({
    queryKey: ['ad-services', slug],
    queryFn: () => adApi.listServices(slug),
    enabled: slug.length > 0,
    // 헬스 상태는 서버 헬스체크 워커가 갱신 — WS 푸시 채널이 없으므로
    // 폴링으로 카드 상태(헬스/재시작 횟수)를 라이브 유지한다 (M4)
    refetchInterval: 15_000,
  });

  // A&D 리더보드 실시간 채널 (M4 — 기존 leaderboard/feed WS 채널 재사용)
  const socket = useEventSocket(slug, { token });
  const useSocketData = socket.connected && socket.leaderboard !== null;

  const lbQuery = useQuery({
    queryKey: ['leaderboard', slug],
    queryFn: () => api.getLeaderboard(slug),
    enabled: slug.length > 0,
    // WS 연결 중에는 REST 폴링 중단 (M3) — WS 해제 시 5초 폴백으로 복귀
    refetchInterval: useSocketData ? false : 5000,
  });

  const services: AdService[] = servicesQuery.data ?? [];
  const event = eventQuery.data;
  const myTeamId = lbQuery.data?.myTeam?.teamId ?? null;
  // WS 스냅샷 우선, 없으면 REST 폴백 (LeaderboardPage와 동일 전략)
  const entries = useSocketData ? (socket.leaderboard ?? []) : (lbQuery.data?.entries ?? []);

  // 내 팀 순위 변경 추적 → aria-live 알림 (섹션 전체 낭독 대신 변경분만, P2)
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

  async function refreshAll(): Promise<void> {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['ad-services', slug] }),
      queryClient.invalidateQueries({ queryKey: ['leaderboard', slug] }),
    ]);
  }

  function failMessage(err: unknown): string {
    return err instanceof ApiError ? err.message : t('common.error');
  }

  async function handleCreate(input: CreateServiceInput): Promise<void> {
    setCreating(true);
    try {
      await adApi.createService(slug, input);
      toast.success(t('ad.created', { name: input.name }));
      await refreshAll();
    } catch (err) {
      toast.error(failMessage(err));
    } finally {
      setCreating(false);
    }
  }

  async function handleRestart(service: AdService): Promise<void> {
    setBusyServiceId(service.id);
    try {
      await adApi.restartService(slug, service.id);
      toast.success(t('ad.restarted', { name: service.name }));
      await refreshAll();
    } catch (err) {
      toast.error(failMessage(err));
    } finally {
      setBusyServiceId(null);
    }
  }

  async function handleDelete(service: AdService): Promise<void> {
    setBusyServiceId(service.id);
    setDeletingService(null);
    try {
      await adApi.deleteService(slug, service.id);
      toast.success(t('ad.deleted', { name: service.name }));
      await refreshAll();
    } catch (err) {
      toast.error(failMessage(err));
    } finally {
      setBusyServiceId(null);
    }
  }

  /**
   * 성공 true / 실패 false 반환 — AdAttackSubmitForm이 실패 시 근거 입력을
   * 보존하기 위해 사용한다 (리뷰 L10)
   */
  async function handleAttack(payload: string): Promise<boolean> {
    if (!attackTargetId) return false;
    setAttacking(true);
    try {
      const res = await adApi.submitAttack(slug, attackTargetId, {
        idempotencyKey: newIdempotencyKey(),
        payload,
      });
      toast.success(t('ad.attack.success', { points: res.attack.pointsAwarded }));
      setAttackOpen(false);
      await refreshAll();
      return true;
    } catch (err) {
      toast.error(failMessage(err));
      return false;
    } finally {
      setAttacking(false);
    }
  }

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

  // 이벤트 상태 반사: live/published에서만 쓰기 액션 허용 —
  // 서버 게이트(services.ts isSubmittableStatus)와 동일 조건
  const actionsEnabled = event != null && isActionableStatus(event.status);
  const statusLabel = event ? t(eventStatusLabelKey(event.status)) : '';

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-fg">
            {t('ad.heading')}
            {event ? ` — ${event.name}` : ''}
          </h1>
          <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted">
            {t('ad.subheading')}
            {event && (
              <Badge variant={EVENT_STATUS_VARIANT[event.status] ?? 'outline'}>
                {statusLabel}
              </Badge>
            )}
          </p>
        </div>
        <nav className="flex items-center gap-2" aria-label={t('ad.heading')}>
          <Link to={`/events/${slug}`}>
            <Button variant="outline" size="sm">
              {t('board.heading')}
            </Button>
          </Link>
          <Link to={`/events/${slug}/leaderboard`}>
            <Button variant="outline" size="sm">
              {t('leaderboard.heading')}
            </Button>
          </Link>
        </nav>
      </div>

      {event && !actionsEnabled && (
        <div
          role="status"
          className="rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning"
        >
          {t('ad.actionsDisabled', { status: statusLabel })}
        </div>
      )}

      <section aria-label={t('ad.services.heading')} className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold tracking-tight text-fg">
            {t('ad.services.heading')}
          </h2>
          {user && (
            <Button size="sm" onClick={() => setAttackOpen(true)}>
              <Swords className="h-4 w-4" aria-hidden />
              {t('ad.attack.heading')}
            </Button>
          )}
        </div>

        {servicesQuery.isPending && (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <Card key={i} className="p-5" aria-hidden>
                <Skeleton className="h-5 w-3/4" />
                <Skeleton className="mt-3 h-4 w-1/2" />
                <Skeleton className="mt-4 h-8 w-full" />
              </Card>
            ))}
          </div>
        )}

        {servicesQuery.isError && (
          <ErrorState
            message={t('common.error')}
            onRetry={() => void servicesQuery.refetch()}
          />
        )}

        {servicesQuery.isSuccess && services.length === 0 && (
          <EmptyState icon={Server} title={t('ad.services.empty')} />
        )}

        {services.length > 0 && (
          <ul className="grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
            {services.map((service) => (
              <li key={service.id}>
                <AdServiceCard
                  service={service}
                  canManage={user !== null}
                  busy={busyServiceId === service.id}
                  actionsDisabled={!actionsEnabled}
                  onRestart={(s) => void handleRestart(s)}
                  onDelete={(s) => setDeletingService(s)}
                  onAttack={(s) => {
                    setAttackTargetId(s.id);
                    setAttackOpen(true);
                  }}
                />
              </li>
            ))}
          </ul>
        )}

        {user && (
          <AdServiceCreateForm
            submitting={creating}
            disabled={!actionsEnabled}
            onSubmit={(input) => void handleCreate(input)}
          />
        )}
      </section>

      {/* 공격 제출 Dialog — 카드 '공격' 버튼 또는 섹션 헤더 버튼으로 연다 */}
      <Dialog open={attackOpen} onOpenChange={setAttackOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{t('ad.attack.heading')}</DialogTitle>
            <DialogDescription>{t('ad.attack.dialogDescription')}</DialogDescription>
          </DialogHeader>
          {!user ? (
            <p className="mt-4 text-sm text-muted">{t('layout.notAuthenticated')}</p>
          ) : servicesQuery.isPending ? (
            <div className="mt-4 flex flex-col gap-2" aria-busy="true">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : (
            <AdAttackSubmitForm
              services={services}
              targetServiceId={attackTargetId}
              onTargetChange={setAttackTargetId}
              submitting={attacking}
              disabled={!actionsEnabled}
              onSubmit={(payload) => handleAttack(payload)}
            />
          )}
        </DialogContent>
      </Dialog>

      {/* 서비스 삭제 확인 Dialog (파괴적 액션) */}
      <Dialog
        open={deletingService !== null}
        onOpenChange={(open) => {
          if (!open) setDeletingService(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('ad.deleteConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('ad.deleteConfirmDescription', { name: deletingService?.name ?? '' })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeletingService(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger"
              disabled={busyServiceId !== null}
              onClick={() => {
                if (deletingService) void handleDelete(deletingService);
              }}
            >
              <Trash2 className="h-4 w-4" aria-hidden />
              {t('ad.delete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 내 팀 순위 변경 알림 (변경분만 announce — 섹션 전체 낭독 방지, P2) */}
      <div role="status" aria-live="polite" className="sr-only">
        {rankAnnouncement}
      </div>

      <section aria-label={t('ad.leaderboard.heading')} className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold tracking-tight text-fg">
          {t('ad.leaderboard.heading')}
        </h2>
        {lbQuery.isPending && !useSocketData && (
          <Card className="p-5" aria-hidden>
            <Skeleton className="h-40 w-full" />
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
            modes={event?.modes ?? ['attack_defense']}
          />
        )}
      </section>
    </div>
  );
}