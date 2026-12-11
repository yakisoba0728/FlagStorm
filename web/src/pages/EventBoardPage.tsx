import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { Challenge } from '@flagstorm/shared';
import { LayoutGrid, List } from 'lucide-react';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { useEventSocket } from '../hooks/useEventSocket';
import { eventStatusLabelKey } from '../components/eventStatus';
import { ChallengeCard } from '../components/board/ChallengeCard';
import { ChallengeDetailDialog } from '../components/board/ChallengeDetailDialog';
import { TeamPanel } from '../components/TeamPanel';
import { Badge, type BadgeProps } from '../components/ui/badge';
import { buttonVariants } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/feedback';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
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

type ViewMode = 'grid' | 'list';

/**
 * 대회 보드 (UX-2): 카테고리별 문제 그리드/리스트 뷰 + 문제 상세 다이얼로그.
 * 카테고리 필터는 Tabs, 뷰 전환(그리드/리스트)은 토글 그룹.
 * 실시간: WS 피드에서 문제 관련 이벤트(flag_solved/hint) 감지 시 해당 카드를
 * 부드럽게 하이라이트하고 디바운스 refetch로 서버 권위 상태를 반영한다.
 */
export default function EventBoardPage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const { user, token } = useAuth();
  const [selected, setSelected] = useState<Challenge | null>(null);
  // 구매한 힌트 id — 모달 재오픈에도 유지 (M5: 서버가 목록에 미노출)
  const [purchasedHintIds, setPurchasedHintIds] = useState<Set<string>>(new Set());
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  // 카테고리 필터 탭 — null이면 전체
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  // 실시간 피드 갱신 하이라이트 대상 문제 id
  const [recentIds, setRecentIds] = useState<Set<string>>(new Set());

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

  const socket = useEventSocket(slug, { token });
  const event = eventQuery.data;
  const challenges = useMemo(() => challengesQuery.data ?? [], [challengesQuery.data]);

  // 카테고리 목록 (오름차순) — 필터 탭
  const categories = useMemo(
    () =>
      [...new Set(challenges.map((c) => c.category))].sort((a, b) =>
        a.localeCompare(b),
      ),
    [challenges],
  );

  // 필터 적용 + 카테고리별 그룹 (카테고리명 오름차순)
  const filtered = useMemo(
    () =>
      activeCategory
        ? challenges.filter((c) => c.category === activeCategory)
        : challenges,
    [challenges, activeCategory],
  );
  const byCategory = useMemo(() => {
    const groups = new Map<string, Challenge[]>();
    for (const challenge of filtered) {
      const list = groups.get(challenge.category) ?? [];
      list.push(challenge);
      groups.set(challenge.category, list);
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [filtered]);

  // 실시간 갱신 — 피드 항목 처리 (중복 제거) → 관련 문제 하이라이트 +
  // 디바운스 refetch (서버 권위 상태). 하이라이트는 4초 후 자동 해제.
  const processedFeedRef = useRef<Set<string>>(new Set());
  const refetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );

  useEffect(() => {
    if (socket.feed.length === 0) return;
    const fresh = socket.feed.filter(
      (item) => !processedFeedRef.current.has(item.id),
    );
    if (fresh.length === 0) return;
    for (const item of fresh) processedFeedRef.current.add(item.id);

    const relevant = fresh.filter(
      (item) =>
        (item.kind === 'flag_solved' || item.kind === 'hint') &&
        item.challengeSlug,
    );
    if (relevant.length === 0) return;

    const ids = new Set<string>();
    for (const item of relevant) {
      const challenge = challenges.find((c) => c.slug === item.challengeSlug);
      if (challenge) ids.add(challenge.id);
    }
    if (ids.size === 0) return;

    setRecentIds((prev) => new Set([...prev, ...ids]));
    if (refetchTimerRef.current) clearTimeout(refetchTimerRef.current);
    refetchTimerRef.current = setTimeout(() => {
      void challengesQuery.refetch();
    }, 1500);
    for (const id of ids) {
      const existing = highlightTimersRef.current.get(id);
      if (existing) clearTimeout(existing);
      highlightTimersRef.current.set(
        id,
        setTimeout(() => {
          setRecentIds((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          highlightTimersRef.current.delete(id);
        }, 4000),
      );
    }
  }, [socket.feed, challenges]); // eslint-disable-line react-hooks/exhaustive-deps

  // 언마운트 시 타이머 정리
  useEffect(
    () => () => {
      if (refetchTimerRef.current) clearTimeout(refetchTimerRef.current);
      for (const timer of highlightTimersRef.current.values()) {
        clearTimeout(timer);
      }
      highlightTimersRef.current.clear();
    },
    [],
  );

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

  if (eventQuery.isPending) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-4 w-96 max-w-full" />
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <Card key={i} className="p-4">
              <Skeleton className="h-5 w-3/4" />
              <Skeleton className="mt-3 h-4 w-1/2" />
            </Card>
          ))}
        </div>
      </div>
    );
  }

  if (!event) return null;

  const statusLabel = t(eventStatusLabelKey(event.status));

  function renderChallenges() {
    if (viewMode === 'list') {
      return (
        <ul className="mt-4 flex list-none flex-col gap-2 p-0">
          {filtered.map((challenge) => (
            <li key={challenge.id}>
              <ChallengeCard
                challenge={challenge}
                onOpen={setSelected}
                recentlyUpdated={recentIds.has(challenge.id)}
                layout="list"
              />
            </li>
          ))}
        </ul>
      );
    }
    if (activeCategory) {
      return (
        <ul className="mt-4 grid list-none gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((challenge) => (
            <li key={challenge.id}>
              <ChallengeCard
                challenge={challenge}
                onOpen={setSelected}
                recentlyUpdated={recentIds.has(challenge.id)}
              />
            </li>
          ))}
        </ul>
      );
    }
    return (
      <div className="mt-4 flex flex-col gap-6">
        {byCategory.map(([category, items]) => (
          <section key={category} aria-label={category}>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
              {category}
            </h3>
            <ul className="mt-2 grid list-none gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
              {items.map((challenge) => (
                <li key={challenge.id}>
                  <ChallengeCard
                    challenge={challenge}
                    onOpen={setSelected}
                    recentlyUpdated={recentIds.has(challenge.id)}
                  />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {/* 헤더 — 대회명 + 상태/모드 배지 + 모드별 내비게이션 */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-fg">
            {event.name}
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Badge variant={STATUS_VARIANT[event.status] ?? 'outline'}>
              {statusLabel}
            </Badge>
            {event.modes.map((mode) => (
              <Badge key={mode} variant="accent">
                {t(`home.modes.${mode}`)}
              </Badge>
            ))}
            {/* 실시간 연결 상태 — 끊기면 재연결 배지 */}
            <span className="inline-flex items-center gap-1.5 text-xs text-muted">
              <span
                className={cn(
                  'h-2 w-2 rounded-full',
                  socket.connected ? 'animate-pulse bg-success' : 'bg-warning',
                )}
                aria-hidden
              />
              {socket.connected ? t('leaderboard.live') : t('board.reconnecting')}
            </span>
          </div>
          {event.description && (
            <p className="mt-2 max-w-2xl text-sm text-muted">{event.description}</p>
          )}
        </div>
        <nav aria-label={t('board.heading')} className="flex flex-wrap gap-2">
          {/* 관리자 진입 — organizer/admin만 표시 (이벤트 스코프 어드민) */}
          {(user?.role === 'organizer' || user?.role === 'admin') && (
            <Link
              to={`/admin/events/${event.slug}`}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
            >
              {t('nav.admin')}
            </Link>
          )}
          {/* 모드별 진입 (리뷰 MEDIUM: A&D/KoTH 페이지 고아 링크 수정) —
              이벤트 modes에 따라 조건부 링크. hybrid는 두 모드를 모두 포함 */}
          {(event.modes.includes('attack_defense') ||
            event.modes.includes('hybrid')) && (
            <Link
              to={`/events/${event.slug}/attack-defense`}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
            >
              {t('ad.heading')}
            </Link>
          )}
          {(event.modes.includes('koth') || event.modes.includes('hybrid')) && (
            <Link
              to={`/events/${event.slug}/king-of-the-hill`}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
            >
              {t('koth.heading')}
            </Link>
          )}
          {event.modes.includes('cyber_range') && (
            <Link
              to={`/events/${event.slug}/range`}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
            >
              {t('range.heading')}
            </Link>
          )}
          {event.modes.includes('training') && (
            <Link
              to={`/events/${event.slug}/training`}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
            >
              {t('training.heading')}
            </Link>
          )}
          <Link
            to={`/events/${event.slug}/leaderboard`}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
          >
            {t('leaderboard.heading')}
          </Link>
          <Link
            to={`/events/${event.slug}/watch`}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
          >
            {t('nav.watch')}
          </Link>
          {/* 운영 링크는 writer 이상 역할에만 노출 (M6 — 서버 권한과 동일선상) */}
        </nav>
      </div>

      {/* FR-CU3: 팀 생성/참가 패널 — 문제 목록 위에 배치 */}
      <TeamPanel slug={event.slug} />

      {/* 문제 보드 — 카테고리 필터 탭 + 그리드/리스트 뷰 */}
      <section aria-labelledby="board-challenges-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2
            id="board-challenges-heading"
            className="text-lg font-semibold tracking-tight text-fg"
          >
            {t('board.heading')}
          </h2>
          {/* 뷰 전환 — 그리드/리스트 */}
          <div
            className="flex items-center rounded-lg bg-surface-2 p-0.5"
            role="group"
            aria-label={t('board.heading')}
          >
            {(
              [
                { mode: 'grid' as const, icon: LayoutGrid, label: t('board.viewGrid') },
                { mode: 'list' as const, icon: List, label: t('board.viewList') },
              ]
            ).map(({ mode, icon: Icon, label }) => (
              <button
                key={mode}
                type="button"
                aria-pressed={viewMode === mode}
                onClick={() => setViewMode(mode)}
                className={cn(
                  'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                  'focus-visible:ring-2 focus-visible:ring-primary/60',
                  viewMode === mode
                    ? 'bg-primary text-primary-fg'
                    : 'text-muted hover:text-fg',
                )}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden />
                {label}
              </button>
            ))}
          </div>
        </div>

        {challengesQuery.isPending && (
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <Card key={i} className="p-4">
                <Skeleton className="h-5 w-3/4" />
                <Skeleton className="mt-3 h-4 w-1/2" />
              </Card>
            ))}
          </div>
        )}

        {challengesQuery.isError && (
          <ErrorState
            className="mt-4"
            message={t('common.error')}
            onRetry={() => void challengesQuery.refetch()}
          />
        )}

        {challengesQuery.isSuccess && challenges.length === 0 && (
          <EmptyState className="mt-4" title={t('board.empty')} />
        )}

        {challengesQuery.isSuccess && challenges.length > 0 && (
          <Tabs
            value={activeCategory ?? 'all'}
            onValueChange={(value) =>
              setActiveCategory(value === 'all' ? null : value)
            }
            className="mt-4"
          >
            <TabsList aria-label={t('board.categories')}>
              <TabsTrigger value="all">{t('board.filterAll')}</TabsTrigger>
              {categories.map((category) => (
                <TabsTrigger key={category} value={category}>
                  {category}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value={activeCategory ?? 'all'}>
              {renderChallenges()}
            </TabsContent>
          </Tabs>
        )}
      </section>

      {selected && (
        <ChallengeDetailDialog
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