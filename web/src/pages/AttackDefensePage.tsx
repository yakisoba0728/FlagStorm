import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, newIdempotencyKey } from '../api/client';
import { adApi, type AdService, type CreateServiceInput } from '../api/servicesClient';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { useEventSocket } from '../hooks/useEventSocket';
import { LeaderboardTable } from '../components/LeaderboardTable';
import { AttackDefenseServiceCard } from '../components/AttackDefenseServiceCard';
import { AttackDefenseCreateForm } from '../components/AttackDefenseCreateForm';
import { AttackSubmitForm } from '../components/AttackSubmitForm';
import {
  STATUS_BADGE_CLASS,
  eventStatusLabelKey,
  isActionableStatus,
} from '../components/eventStatus';

/**
 * Attack & Defense 모드 페이지 (FR-A6~A9):
 * - 서비스 관리 (목록/생성/재시작/삭제) — ServiceCard 그리드
 * - 공격 제출 (대상 선택 + 근거) — AttackSubmitForm
 * - 방어 상태 (헬스 인디케이터) — ServiceCard 내 lastCheckOk 기반
 * - A&D 리더보드 (공격/방어 분해 컬럼) — LeaderboardTable (attack_defense 모드)
 *
 * 라우트: /events/:slug/attack-defense (App.tsx 통합 시 등록 필요).
 */
export default function AttackDefensePage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const { user, token } = useAuth();
  const queryClient = useQueryClient();

  const [attackTargetId, setAttackTargetId] = useState('');
  const [busyServiceId, setBusyServiceId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [attacking, setAttacking] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
    // 이벤트 상태 반사 (리뷰 MEDIUM #3): 페이지 진입 시 항상 최신 상태 조회 —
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

  function errorMessage(err: unknown): string {
    return err instanceof ApiError ? err.message : t('common.error');
  }

  async function handleCreate(input: CreateServiceInput): Promise<void> {
    setCreating(true);
    setActionError(null);
    setActionMessage(null);
    try {
      await adApi.createService(slug, input);
      setActionMessage(t('ad.created', { name: input.name }));
      await refreshAll();
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setCreating(false);
    }
  }

  async function handleRestart(service: AdService): Promise<void> {
    setBusyServiceId(service.id);
    setActionError(null);
    setActionMessage(null);
    try {
      await adApi.restartService(slug, service.id);
      setActionMessage(t('ad.restarted', { name: service.name }));
      await refreshAll();
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusyServiceId(null);
    }
  }

  async function handleDelete(service: AdService): Promise<void> {
    setBusyServiceId(service.id);
    setActionError(null);
    setActionMessage(null);
    try {
      await adApi.deleteService(slug, service.id);
      setActionMessage(t('ad.deleted', { name: service.name }));
      await refreshAll();
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusyServiceId(null);
    }
  }

  /** 카드 '공격' 버튼 → 공격 폼으로 스크롤 + 대상 셀렉트에 포커스 (NFR-4 키보드 내비게이션) */
  function focusAttackForm(): void {
    const reduceMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document
      .getElementById('ad-attack-form')
      ?.scrollIntoView({
        behavior: reduceMotion ? 'auto' : 'smooth',
        block: 'start',
      });
    document
      .getElementById('ad-attack-target-select')
      ?.focus({ preventScroll: true });
  }

  /** 성공 true / 실패 false 반환 — AttackSubmitForm이 실패 시 근거 입력을
   *  보존하기 위해 사용한다 (리뷰 L10) */
  async function handleAttack(payload: string): Promise<boolean> {
    if (!attackTargetId) return false;
    setAttacking(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await adApi.submitAttack(slug, attackTargetId, {
        idempotencyKey: newIdempotencyKey(),
        payload,
      });
      setActionMessage(
        t('ad.attack.success', { points: res.attack.pointsAwarded }),
      );
      await refreshAll();
      return true;
    } catch (err) {
      setActionError(errorMessage(err));
      return false;
    } finally {
      setAttacking(false);
    }
  }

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

  // 이벤트 상태 반사 (리뷰 MEDIUM): live/published에서만 쓰기 액션 허용 —
  // 서버 게이트(services.ts isSubmittableStatus)와 동일 조건
  const actionsEnabled = event != null && isActionableStatus(event.status);
  const statusLabel = event ? t(eventStatusLabelKey(event.status)) : '';

  return (
    <div>
      <div className="modal-header" style={{ marginBottom: '0.5rem' }}>
        <div>
          <h1 className="page-heading" style={{ marginBottom: 0 }}>
            {t('ad.heading')}
            {event ? ` — ${event.name}` : ''}
          </h1>
          <p className="page-subheading" style={{ marginBottom: 0 }}>
            {t('ad.subheading')}
            {event && (
              <span
                className={STATUS_BADGE_CLASS[event.status]}
                style={{ marginLeft: '0.4rem' }}
              >
                {statusLabel}
              </span>
            )}
          </p>
        </div>
        <nav className="app-nav" aria-label={t('ad.heading')}>
          <Link to={`/events/${slug}`} className="btn btn-small">
            {t('board.heading')}
          </Link>
          <Link to={`/events/${slug}/leaderboard`} className="btn btn-small">
            {t('leaderboard.heading')}
          </Link>
        </nav>
      </div>

      {event && !actionsEnabled && (
        <p className="page-subheading" role="status">
          {t('ad.actionsDisabled', { status: statusLabel })}
        </p>
      )}

      {user && (actionError || actionMessage) && (
        <div role="status" aria-live="polite">
          {actionError && <p className="form-error">{actionError}</p>}
          {actionMessage && !actionError && (
            <p style={{ color: 'var(--success)' }}>{actionMessage}</p>
          )}
        </div>
      )}

      <section aria-label={t('ad.services.heading')}>
        <h2 className="category-title">{t('ad.services.heading')}</h2>
        {servicesQuery.isPending && <p>{t('common.loading')}</p>}
        {servicesQuery.isError && <p className="form-error">{t('common.error')}</p>}
        {servicesQuery.isSuccess && services.length === 0 && (
          <p className="empty-state">{t('ad.services.empty')}</p>
        )}
        <ul className="challenge-grid">
          {services.map((service) => (
            <li key={service.id}>
              <AttackDefenseServiceCard
                service={service}
                canManage={user !== null}
                busy={busyServiceId === service.id}
                actionsDisabled={!actionsEnabled}
                onRestart={(s) => void handleRestart(s)}
                onDelete={(s) => void handleDelete(s)}
                onAttack={(s) => {
                  setAttackTargetId(s.id);
                  focusAttackForm();
                }}
              />
            </li>
          ))}
        </ul>
        {user && (
          <AttackDefenseCreateForm
            submitting={creating}
            disabled={!actionsEnabled}
            onSubmit={(input) => void handleCreate(input)}
          />
        )}
      </section>

      <section id="ad-attack-form" aria-label={t('ad.attack.heading')}>
        {user ? (
          <AttackSubmitForm
            services={services}
            targetServiceId={attackTargetId}
            onTargetChange={setAttackTargetId}
            submitting={attacking}
            disabled={!actionsEnabled}
            onSubmit={(payload) => handleAttack(payload)}
          />
        ) : (
          <p className="page-subheading">{t('layout.notAuthenticated')}</p>
        )}
      </section>

      {/* 내 팀 순위 변경 알림 (변경분만 announce — 섹션 전체 낭독 방지, P2) */}
      <div role="status" aria-live="polite" className="visually-hidden">
        {rankAnnouncement}
      </div>

      <section aria-label={t('ad.leaderboard.heading')}>
        <h2 className="category-title">{t('ad.leaderboard.heading')}</h2>
        {lbQuery.isPending && !useSocketData && <p>{t('common.loading')}</p>}
        {lbQuery.isError && !useSocketData && (
          <p className="form-error">{t('common.error')}</p>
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