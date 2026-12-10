import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import {
  rangeApi,
  type RangeEnvironment,
  type RangeEnvironmentAction,
} from '../api/rangesClient';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { RangeEnvironmentCard } from '../components/RangeEnvironmentCard';
import { RangeTemplateCard } from '../components/RangeTemplateCard';

/**
 * Cyber Range 모드 화면 — FR-C1..C4: 팀 환경 대시보드 + 템플릿 갤러리.
 *
 * 환경 카드: 상태 배지, 엔드포인트 링크, 목표 체크리스트 + 점수, 액션 버튼.
 * 상태 변화는 aria-live 영역으로 알림 (NFR-4). 템플릿 생성 폼은
 * organizer/admin/이벤트 작성자에게 노출된다.
 *
 * 라우트: /events/:slug/range (App.tsx 와이어링 대상 — 보고 참조).
 */
export default function RangePage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const { user } = useAuth();
  const queryClient = useQueryClient();

  const [liveMessage, setLiveMessage] = useState<string | null>(null);
  const [actingEnvId, setActingEnvId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // 템플릿 생성 폼 상태 (organizer — FR-C1)
  const [formSlug, setFormSlug] = useState('');
  const [formName, setFormName] = useState('');
  const [formImage, setFormImage] = useState('');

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
      setLiveMessage(t('range.templateCreated', { name: template.name }));
      setFormSlug('');
      setFormName('');
      setFormImage('');
      void queryClient.invalidateQueries({ queryKey: ['range', 'templates', slug] });
    },
    onError: (err) => {
      setActionError(
        err instanceof ApiError && err.message ? err.message : t('common.error'),
      );
    },
  });

  async function handleAction(env: RangeEnvironment, action: RangeEnvironmentAction) {
    setActingEnvId(env.instance.id);
    setActionError(null);
    try {
      const result = await rangeApi.actOnEnvironment(env.instance.id, action);
      setLiveMessage(
        t('range.actionDone', {
          action: t(`range.action${action.charAt(0).toUpperCase()}${action.slice(1)}`),
          status: result.environment.instance.status,
        }),
      );
      await queryClient.invalidateQueries({ queryKey: ['range', 'environments', slug] });
    } catch (err) {
      setActionError(
        err instanceof ApiError && err.message ? err.message : t('common.error'),
      );
    } finally {
      setActingEnvId(null);
    }
  }

  function handleCreateTemplate(event: FormEvent) {
    event.preventDefault();
    if (!formSlug.trim() || !formName.trim() || createTemplateMutation.isPending) return;
    createTemplateMutation.mutate({
      slug: formSlug.trim(),
      name: formName.trim(),
      image: formImage.trim(),
    });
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
      <div>
        <h1 className="page-heading">{t('board.notFound')}</h1>
        <Link to="/" className="btn">
          {t('board.backToHome')}
        </Link>
      </div>
    );
  }

  if (!event) {
    return <p>{t('common.loading')}</p>;
  }

  return (
    <div>
      <div className="modal-header" style={{ marginBottom: '0.5rem' }}>
        <div>
          <h1 className="page-heading" style={{ marginBottom: 0 }}>
            {t('range.heading')} — {event.name}
          </h1>
          <p className="page-subheading" style={{ marginBottom: 0 }}>
            {t('range.subheading')}
          </p>
        </div>
        <nav className="app-nav" aria-label={t('range.heading')}>
          <Link to={`/events/${event.slug}`} className="btn btn-small">
            {t('range.backToEvent')}
          </Link>
        </nav>
      </div>

      {/* 상태 변화 알림 — NFR-4 aria-live */}
      <div aria-live="polite" data-testid="range-live-status" className="visually-hidden">
        {liveMessage ?? ''}
      </div>
      {actionError && (
        <p className="form-error" role="alert" data-testid="range-action-error">
          {actionError}
        </p>
      )}

      <section aria-labelledby="range-envs-heading">
        <h2 id="range-envs-heading" className="section-heading">
          {t('range.environmentsHeading')}
        </h2>

        {environmentsQuery.isPending && <p>{t('common.loading')}</p>}
        {environmentsQuery.isError && <p className="form-error">{t('common.error')}</p>}
        {environmentsQuery.isSuccess && environments.length === 0 && (
          <p className="empty-state">{t('range.empty')}</p>
        )}

        <ul className="challenge-grid" style={{ listStyle: 'none', padding: 0 }}>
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
      </section>

      <section aria-labelledby="range-templates-heading">
        <h2 id="range-templates-heading" className="section-heading">
          {t('range.templatesHeading')}
        </h2>

        {templatesQuery.isPending && <p>{t('common.loading')}</p>}
        {templatesQuery.isError && <p className="form-error">{t('common.error')}</p>}
        {templatesQuery.isSuccess && templates.length === 0 && (
          <p className="empty-state">{t('range.templatesEmpty')}</p>
        )}

        <ul className="challenge-grid" style={{ listStyle: 'none', padding: 0 }}>
          {templates.map((template) => (
            <li key={template.id}>
              <RangeTemplateCard template={template} editable={canManage} />
            </li>
          ))}
        </ul>
      </section>

      {canManage && (
        <section aria-labelledby="range-create-heading">
          <h2 id="range-create-heading" className="section-heading">
            {t('range.createHeading')}
          </h2>
          <form onSubmit={handleCreateTemplate} className="challenge-card">
            <div style={{ display: 'grid', gap: '0.5rem' }}>
              <label>
                {t('range.createSlug')}
                <input
                  value={formSlug}
                  onChange={(e) => setFormSlug(e.target.value)}
                  placeholder="my-range"
                  data-testid="range-create-slug"
                  required
                />
              </label>
              <label>
                {t('range.createName')}
                <input
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder="My Range"
                  data-testid="range-create-name"
                  required
                />
              </label>
              <label>
                {t('range.createImage')}
                <input
                  value={formImage}
                  onChange={(e) => setFormImage(e.target.value)}
                  placeholder="nginx:alpine"
                  data-testid="range-create-image"
                />
              </label>
              <button
                type="submit"
                className="btn"
                disabled={createTemplateMutation.isPending}
                data-testid="range-create-submit"
              >
                {createTemplateMutation.isPending
                  ? t('range.creating')
                  : t('range.createSubmit')}
              </button>
            </div>
          </form>
        </section>
      )}
    </div>
  );
}