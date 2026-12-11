import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import { Badge, type BadgeProps } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { CreateEventDialog } from '../components/CreateEventDialog';
import { eventStatusLabelKey } from '../components/eventStatus';
import { ErrorState, Skeleton } from '../components/ui/feedback';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { AdminAuditTab } from '../components/admin/AdminAuditTab';
import { AdminChallengesTab } from '../components/admin/AdminChallengesTab';
import { AdminOverviewTab } from '../components/admin/AdminOverviewTab';
import { AdminSystemTab } from '../components/admin/AdminSystemTab';
import { AdminTeamsTab } from '../components/admin/AdminTeamsTab';
import { AdminUsersTab } from '../components/admin/AdminUsersTab';

/** 대회 상태 → 배지 variant (HomePage와 동일 매핑 — 의미 색 일관성) */
const STATUS_VARIANT: Record<string, NonNullable<BadgeProps['variant']>> = {
  draft: 'outline',
  published: 'accent',
  live: 'success',
  scoring: 'warning',
  finished: 'muted',
  archived: 'muted',
};

/**
 * 운영자 화면 (FR-O1/O2) — 탭 기반 고밀도 관리 UI.
 * 개요(상태·공지·통계) / 챌린지(CRUD·대량 가져오기) / 팀(목록·점수 조정) /
 * 사용자(역할) / 감사(로그) / 시스템(백업·가져오기·페이즈·규칙).
 * 라우트: /admin/events/:slug (AdminGate가 author 이상을 게이트한다).
 */
export default function AdminPage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const navigate = useNavigate();
  const [showCreate, setShowCreate] = useState(false);

  const { data: event, isPending, isError, refetch } = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
  });

  if (isPending) {
    return (
      <div className="flex flex-col gap-6" aria-busy="true">
        <div className="flex flex-col gap-2">
          <Skeleton className="h-8 w-56" />
          <Skeleton className="h-4 w-72" />
        </div>
        <Skeleton className="h-10 w-full sm:w-96" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (isError || !event) {
    return (
      <div className="flex flex-col gap-4">
        <ErrorState message={t('board.notFound')} onRetry={() => void refetch()} />
        <div>
          <Link to="/" className="text-sm font-medium text-primary hover:underline">
            {t('board.backToHome')}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {/* 페이지 헤더 — 대회 이름 + 상태 배지 + 보드 링크 + 새 대회 */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-fg">
              {t('admin.heading')}
            </h1>
            <Badge variant={STATUS_VARIANT[event.status] ?? 'outline'}>
              {t(eventStatusLabelKey(event.status))}
            </Badge>
          </div>
          <p className="text-sm text-muted">
            {event.name}{' '}
            <span aria-hidden>·</span>{' '}
            <Link
              to={`/events/${event.slug}`}
              className="font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-primary/60 rounded-sm"
            >
              {t('admin.viewBoard')}
            </Link>
          </p>
        </div>
        <Button onClick={() => setShowCreate(true)}>
          <Plus className="h-4 w-4" aria-hidden />
          {t('home.createEvent')}
        </Button>
      </header>

      {/* 탭 — 모바일에서는 가로 스크롤, 콘텐츠는 세로 스택 */}
      <Tabs defaultValue="overview">
        <TabsList
          className="flex w-full snap-x overflow-x-auto sm:w-auto sm:snap-none"
          aria-label={t('admin.heading')}
        >
          <TabsTrigger value="overview" className="snap-start">
            {t('admin.tabs.overview')}
          </TabsTrigger>
          <TabsTrigger value="challenges" className="snap-start">
            {t('admin.tabs.challenges')}
          </TabsTrigger>
          <TabsTrigger value="teams" className="snap-start">
            {t('admin.tabs.teams')}
          </TabsTrigger>
          <TabsTrigger value="users" className="snap-start">
            {t('admin.tabs.users')}
          </TabsTrigger>
          <TabsTrigger value="audit" className="snap-start">
            {t('admin.tabs.audit')}
          </TabsTrigger>
          <TabsTrigger value="system" className="snap-start">
            {t('admin.tabs.system')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="overview">
          <AdminOverviewTab event={event} />
        </TabsContent>
        <TabsContent value="challenges">
          <AdminChallengesTab slug={event.slug} />
        </TabsContent>
        <TabsContent value="teams">
          <AdminTeamsTab slug={event.slug} />
        </TabsContent>
        <TabsContent value="users">
          <AdminUsersTab />
        </TabsContent>
        <TabsContent value="audit">
          <AdminAuditTab slug={event.slug} />
        </TabsContent>
        <TabsContent value="system">
          <AdminSystemTab slug={event.slug} />
        </TabsContent>
      </Tabs>

      {/* 새 대회 — 생성 후 해당 대회의 관리 페이지로 이동 */}
      <CreateEventDialog
        open={showCreate}
        onClose={() => setShowCreate(false)}
        onCreated={(newSlug) => navigate(`/admin/events/${newSlug}`)}
      />
    </div>
  );
}