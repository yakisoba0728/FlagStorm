import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Boxes, LayoutTemplate } from 'lucide-react';
import { api, ApiError } from '../api/client';
import {
  rangeApi,
  type RangeEnvironment,
  type RangeEnvironmentAction,
} from '../api/rangesClient';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/feedback';
import { RangeEnvironmentCard } from '../components/range/RangeEnvironmentCard';
import { RangeTemplateCard } from '../components/range/RangeTemplateCard';
import { RangeTemplateCreateForm } from '../components/range/RangeTemplateCreateForm';

/** 카드 그리드 로딩 스켈레톤 (환경/템플릿 섹션 공용) */
function CardGridSkeleton() {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {Array.from({ length: 3 }).map((_, i) => (
        <Card key={i} className="p-5" aria-hidden>
          <Skeleton className="h-5 w-3/4" />
          <Skeleton className="mt-3 h-4 w-1/2" />
          <Skeleton className="mt-4 h-3 w-2/3" />
        </Card>
      ))}
    </div>
  );
}

/**
 * Cyber Range 모드 화면 — FR-C1..C4: 팀 환경 대시보드 + 템플릿 갤러리.
 *
 * 환경 카드: 상태 배지, 엔드포인트 링크, 목표 체크리스트 + 점수, 라이프사이클
 * 액션 버튼(파괴적 액션은 확인 Dialog). 템플릿 생성 폼은 organizer/admin/
 * 이벤트 작성자에게 노출된다. 뮤테이션 결과는 토스트(sonner)로 알림.
 *
 * 라우트: /events/:slug/range (App.tsx에서 등록됨).
 */
export default function RangePage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const { user } = useAuth();
  const queryClient = useQueryClient();

  const [actingEnvId, setActingEnvId] = useState<string | null>(null);

  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
  });

  const templatesQuery = useQuery({
    queryKey: ['range', 'templates', slug],
    queryFn: () => rangeApi.listTemplates(slug),
    enabled: slug.length > 0,
  });

  // 환경 목록 — WS 푸시 채널이 없어 15초 폴링으로 라이브 보드 유지
  const environmentsQuery = useQuery({
    queryKey: ['range', 'environments', slug],
    queryFn: () => rangeApi.listEnvironments(slug),
    enabled: slug.length > 0,
    refetchInterval: 15_000,
  });

  const createTemplateMutation = useMutation({
    mutationFn: (input: { slug: string; name: string; image: string }) =>
      rangeApi.createTemplate(slug, {
        slug: input.slug,
        name: input.name,
        topology: [
          {
            name: 'web',
            image: input.image || undefined,
            ports: [{ internal: 80, protocol: 'http' }],
            healthcheck: { type: 'http', path: '/' },
          },
        ],
        quotas: {},
        objectives: [],
      }),
    onSuccess: (template) => {
      toast.success(t('range.templateCreated', { name: template.name }));
      void queryClient.invalidateQueries({ queryKey: ['range', 'templates', slug] });
    },
    onError: (err) => {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('common.error'),
      );
    },
  });

  async function handleAction(env: RangeEnvironment, action: RangeEnvironmentAction) {
    setActingEnvId(env.instance.id);
    try {
      const result = await rangeApi.actOnEnvironment(env.instance.id, action);
      toast.success(
        t('range.actionDone', {
          action: t(`range.action${action.charAt(0).toUpperCase()}${action.slice(1)}`),
          status: result.environment.instance.status,
        }),
      );
      await queryClient.invalidateQueries({ queryKey: ['range', 'environments', slug] });
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('common.error'),
      );
    } finally {
      setActingEnvId(null);
    }
  }

  const event = eventQuery.data;
  const templates = templatesQuery.data ?? [];
  const environments = environmentsQuery.data ?? [];
  const canManage =
    user != null &&
    (user.role === 'organizer' ||
      user.role === 'admin' ||
      (event != null && event.createdBy === user.id));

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

  if (!event) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-fg">
            {t('range.heading')} — {event.name}
          </h1>
          <p className="mt-1 text-sm text-muted">{t('range.subheading')}</p>
        </div>
        <nav className="flex items-center gap-2" aria-label={t('range.heading')}>
          <Link to={`/events/${event.slug}`}>
            <Button variant="outline" size="sm">
              {t('range.backToEvent')}
            </Button>
          </Link>
        </nav>
      </div>

      <section aria-labelledby="range-envs-heading" className="flex flex-col gap-4">
        <h2 id="range-envs-heading" className="text-lg font-semibold tracking-tight text-fg">
          {t('range.environmentsHeading')}
        </h2>

        {environmentsQuery.isPending && <CardGridSkeleton />}
        {environmentsQuery.isError && (
          <ErrorState
            message={t('common.error')}
            onRetry={() => void environmentsQuery.refetch()}
          />
        )}
        {environmentsQuery.isSuccess && environments.length === 0 && (
          <EmptyState icon={Boxes} title={t('range.empty')} />
        )}

        {environments.length > 0 && (
          <ul className="grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
            {environments.map((env) => (
              <li key={env.instance.id}>
                <RangeEnvironmentCard
                  environment={env}
                  onAction={handleAction}
                  acting={actingEnvId === env.instance.id}
                  canAct={user != null}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="range-templates-heading" className="flex flex-col gap-4">
        <h2 id="range-templates-heading" className="text-lg font-semibold tracking-tight text-fg">
          {t('range.templatesHeading')}
        </h2>

        {templatesQuery.isPending && <CardGridSkeleton />}
        {templatesQuery.isError && (
          <ErrorState
            message={t('common.error')}
            onRetry={() => void templatesQuery.refetch()}
          />
        )}
        {templatesQuery.isSuccess && templates.length === 0 && (
          <EmptyState icon={LayoutTemplate} title={t('range.templatesEmpty')} />
        )}

        {templates.length > 0 && (
          <ul className="grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
            {templates.map((template) => (
              <li key={template.id}>
                <RangeTemplateCard template={template} editable={canManage} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {canManage && (
        <section aria-labelledby="range-create-heading" className="flex flex-col gap-4">
          <h2 id="range-create-heading" className="sr-only">
            {t('range.createHeading')}
          </h2>
          <RangeTemplateCreateForm
            submitting={createTemplateMutation.isPending}
            onSubmit={(input) => createTemplateMutation.mutate(input)}
          />
        </section>
      )}
    </div>
  );
}