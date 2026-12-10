import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { Challenge } from '@flagstorm/shared';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { ChallengeCard } from '../components/ChallengeCard';
import { ChallengeModal } from '../components/ChallengeModal';
import { TeamPanel } from '../components/TeamPanel';
import { STATUS_BADGE_CLASS, eventStatusLabelKey } from '../components/eventStatus';

/** 대회 보드 (UX-2): 카테고리별 문제 그리드 + 문제 상세 모달 */
export default function EventBoardPage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const { user } = useAuth();
  const [selected, setSelected] = useState<Challenge | null>(null);
  // 구매한 힌트 id — 모달 재오픈에도 유지 (M5: 서버가 목록에 미노출)
  const [purchasedHintIds, setPurchasedHintIds] = useState<Set<string>>(new Set());

  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
  });

  const challengesQuery = useQuery({
    queryKey: ['challenges', slug],
    queryFn: () => api.listChallenges(slug),
    enabled: slug.length > 0,
  });

  const event = eventQuery.data;
  const challenges = useMemo(() => challengesQuery.data ?? [], [challengesQuery.data]);

  // 카테고리별 그룹 (카테고리명 오름차순)
  const byCategory = useMemo(() => {
    const groups = new Map<string, Challenge[]>();
    for (const challenge of challenges) {
      const list = groups.get(challenge.category) ?? [];
      list.push(challenge);
      groups.set(challenge.category, list);
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [challenges]);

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

  if (eventQuery.isPending) {
    return <p>{t('common.loading')}</p>;
  }

  if (!event) return null;

  return (
    <div>
      <div className="modal-header" style={{ marginBottom: '0.5rem' }}>
        <div>
          <h1 className="page-heading" style={{ marginBottom: 0 }}>
            {event.name}
          </h1>
          <p className="page-subheading" style={{ marginBottom: 0 }}>
            <span className={STATUS_BADGE_CLASS[event.status]}>
              {t(eventStatusLabelKey(event.status))}
            </span>{' '}
            {event.modes.map((mode) => (
              <span key={mode} className="chip" style={{ marginLeft: '0.25rem' }}>
                {t(`home.modes.${mode}`)}
              </span>
            ))}
          </p>
        </div>
        <nav className="app-nav" aria-label={t('board.heading')}>
          {/* 모드별 진입 (리뷰 MEDIUM: A&D/KoTH 페이지 고아 링크 수정) —
              이벤트 modes에 따라 조건부 링크. hybrid는 두 모드를 모두 포함 */}
          {(event.modes.includes('attack_defense') ||
            event.modes.includes('hybrid')) && (
            <Link
              to={`/events/${event.slug}/attack-defense`}
              className="btn btn-small"
            >
              {t('ad.heading')}
            </Link>
          )}
          {(event.modes.includes('koth') || event.modes.includes('hybrid')) && (
            <Link
              to={`/events/${event.slug}/king-of-the-hill`}
              className="btn btn-small"
            >
              {t('koth.heading')}
            </Link>
          )}
          {event.modes.includes('cyber_range') && (
            <Link
              to={`/events/${event.slug}/range`}
              className="btn btn-small"
            >
              {t('range.heading')}
            </Link>
          )}
          {event.modes.includes('training') && (
            <Link
              to={`/events/${event.slug}/training`}
              className="btn btn-small"
            >
              {t('training.heading')}
            </Link>
          )}
          <Link to={`/events/${event.slug}/leaderboard`} className="btn btn-small">
            {t('leaderboard.heading')}
          </Link>
          <Link to={`/events/${event.slug}/watch`} className="btn btn-small">
            {t('nav.watch')}
          </Link>
          {/* 운영 링크는 writer 이상 역할에만 노출 (M6 — 서버 권한과 동일선상) */}
          {user && user.role !== 'player' && (
            <Link to={`/admin/events/${event.slug}`} className="btn btn-small">
              {t('nav.admin')}
            </Link>
          )}
        </nav>
      </div>

      {event.description && <p className="page-subheading">{event.description}</p>}

      {/* FR-CU3: 팀 생성/참가 패널 — 문제 목록 위에 배치 */}
      <div style={{ marginBottom: '1rem' }}>
        <TeamPanel slug={event.slug} />
      </div>

      {challengesQuery.isPending && <p>{t('common.loading')}</p>}
      {challengesQuery.isError && <p className="form-error">{t('common.error')}</p>}

      {challengesQuery.isSuccess && challenges.length === 0 && (
        <p className="empty-state">{t('board.empty')}</p>
      )}

      {byCategory.map(([category, items]) => (
        <section key={category} className="category-section" aria-label={category}>
          <h2 className="category-title">{category}</h2>
          <ul className="challenge-grid">
            {items.map((challenge) => (
              <li key={challenge.id}>
                <ChallengeCard challenge={challenge} onOpen={setSelected} />
              </li>
            ))}
          </ul>
        </section>
      ))}

      {selected && (
        <ChallengeModal
          eventSlug={event.slug}
          challenge={selected}
          purchasedHintIds={purchasedHintIds}
          onHintPurchased={(hintId) => {
            setPurchasedHintIds((prev) => new Set(prev).add(hintId));
            // 구매로 변한 파생 필드(solveCount/myStatus 등) 갱신 (M5)
            void challengesQuery.refetch();
          }}
          onClose={() => setSelected(null)}
          onSolved={() => {
            // solved 상태 갱신을 위해 목록 재조회
            void challengesQuery.refetch();
          }}
        />
      )}
    </div>
  );
}