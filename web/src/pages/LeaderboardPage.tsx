import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { phasesApi } from '../api/phasesClient';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { useEventSocket } from '../hooks/useEventSocket';
import { LeaderboardTable } from '../components/LeaderboardTable';

/**
 * 실시간 리더보드 (UX-4): WS 연결 시 실시간 갱신, 불가 시 5초 폴백.
 * 내 팀 행 하이라이트 + 내 팀 순위 변경을 aria-live로 알림.
 *
 * M4 (T8): 하이브리드 페이즈 탭 (FR-H4) — 상단 탭에서 통합/페이즈별 뷰 전환.
 * 페이즈 탭은 키보드 화살표 내비게이션(NFR-4), 뷰 전환은 aria-live로 알림.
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
  // 선택된 탭 → 패널 라벨 association (WAI-ARIA tabs 패턴)
  const activeTabId =
    activePhaseId === null ? 'leaderboard-tab-overall' : `leaderboard-tab-${activePhaseId}`;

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

      {/* M4 (T8): 페이즈 탭 (FR-H4) — 통합 | 페이즈별, 화살표 키 내비게이션 (NFR-4) */}
      {phases.length > 0 && (
        <div
          role="tablist"
          aria-label={t('leaderboard.phaseTabs')}
          style={{
            display: 'flex',
            gap: '0.4rem',
            marginBottom: '0.75rem',
            flexWrap: 'wrap',
          }}
          onKeyDown={(e) => {
            // 화살표 키 로빙 — 통합(null) + 페이즈 순환 선택 (NFR-4)
            const ids: Array<string | null> = [null, ...phases.map((p) => p.id)];
            const current =
              activePhaseId === null ? 0 : Math.max(0, ids.indexOf(activePhaseId));
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
              e.preventDefault();
              setActivePhaseId(ids[(current + 1) % ids.length] ?? null);
            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
              e.preventDefault();
              setActivePhaseId(ids[(current - 1 + ids.length) % ids.length] ?? null);
            }
          }}
        >
          <button
            type="button"
            role="tab"
            id="leaderboard-tab-overall"
            aria-controls="leaderboard-tabpanel"
            aria-selected={activePhaseId === null}
            tabIndex={activePhaseId === null ? 0 : -1}
            className={`btn btn-small${activePhaseId === null ? ' btn-primary' : ''}`}
            onClick={() => setActivePhaseId(null)}
          >
            {t('leaderboard.tabOverall')}
          </button>
          {phases.map((phase) => (
            <button
              key={phase.id}
              type="button"
              role="tab"
              id={`leaderboard-tab-${phase.id}`}
              aria-controls="leaderboard-tabpanel"
              aria-selected={activePhaseId === phase.id}
              tabIndex={activePhaseId === phase.id ? 0 : -1}
              className={`btn btn-small${activePhaseId === phase.id ? ' btn-primary' : ''}`}
              onClick={() => setActivePhaseId(phase.id)}
            >
              {phase.name}
              {phase.status === 'active' && (
                <span className="badge badge-live" style={{ marginLeft: '0.3rem' }}>
                  {t('leaderboard.phaseActiveBadge')}
                </span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* 내 팀 순위 변경 알림 (NFR-4 aria-live) */}
      <div role="status" aria-live="polite" className="visually-hidden">
        {rankAnnouncement}
      </div>

      {/* M4: 페이즈 뷰 전환 알림 (NFR-4 aria-live) */}
      {phases.length > 0 && (
        <div role="status" aria-live="polite" className="visually-hidden">
          {activePhase
            ? t('leaderboard.phaseViewAnnounce', { name: activePhase.name })
            : t('leaderboard.overallViewAnnounce')}
        </div>
      )}

      {/* 탭 패널 — 로딩/오류/테이블 (WAI-ARIA tabs: 패널은 선택 탭과 association) */}
      <div
        id="leaderboard-tabpanel"
        role="tabpanel"
        aria-labelledby={activeTabId}
        tabIndex={0}
      >
        {activePhase
          ? phaseLbQuery.isPending && <p>{t('common.loading')}</p>
          : lbQuery.isPending && !useSocketData && <p>{t('common.loading')}</p>}

        {activePhase
          ? phaseLbQuery.isError && <p className="form-error">{t('common.error')}</p>
          : lbQuery.isError && !useSocketData && (
              <p className="form-error">{t('common.error')}</p>
            )}

        {(activePhase
          ? phaseLbQuery.isSuccess
          : useSocketData || lbQuery.isSuccess) && (
          <LeaderboardTable
            entries={entries}
            myTeamId={myTeamId}
            modes={
              activePhase
                ? [activePhase.mode]
                : (eventQuery.data?.modes ?? [])
            }
          />
        )}
      </div>
    </div>
  );
}