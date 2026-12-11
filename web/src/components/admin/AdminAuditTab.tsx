/**
 * 감사 탭 — 감사 로그 뷰어 (FR-O4).
 *
 * GET /events/:slug/audit?limit&offset&actor&action 로 조회한다. 실행자/액션
 * 필터와 페이지네이션(이전/다음)을 제공한다. 항목의 before/after는 JSON
 * Details로 표시한다.
 *
 * 접근성(NFR-4): 테이블에 aria-label, 로딩·결과 수는 aria-live.
 */
import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { adminApi, type AuditEntry } from '../../api/adminClient';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { EmptyState, ErrorState, Skeleton } from '../ui/feedback';
import { Input, Label } from '../ui/field';
import { fieldClass, tdClass, thClass, trClass } from './adminClasses';

const PAGE_SIZE = 20;

export interface AdminAuditTabProps {
  /** 이벤트 슬러그 */
  slug: string;
}

function formatEntryDetails(entry: AuditEntry): string {
  const parts: string[] = [];
  if (entry.before && typeof entry.before === 'object') {
    parts.push(JSON.stringify(entry.before));
  }
  if (entry.after && typeof entry.after === 'object') {
    parts.push(JSON.stringify(entry.after));
  }
  return parts.join(' → ');
}

/** 감사 탭 — 감사 로그 테이블 + 필터 + 페이지네이션 */
export function AdminAuditTab({ slug }: AdminAuditTabProps) {
  const { t, locale } = useI18n();
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [offset, setOffset] = useState(0);

  // 적용된 필터(제출 시점) — 입력 중 실시간 조회를 피한다
  const [appliedActor, setAppliedActor] = useState('');
  const [appliedAction, setAppliedAction] = useState('');

  const auditQuery = useQuery({
    queryKey: ['audit', slug, appliedActor, appliedAction, offset],
    queryFn: () =>
      adminApi.getAudit(slug, {
        limit: PAGE_SIZE,
        offset,
        ...(appliedActor ? { actor: appliedActor } : {}),
        ...(appliedAction ? { action: appliedAction } : {}),
      }),
    enabled: slug.length > 0,
  });

  function handleFilterSubmit(event: FormEvent) {
    event.preventDefault();
    setAppliedActor(actor.trim());
    setAppliedAction(action.trim());
    setOffset(0);
  }

  const entries = auditQuery.data?.entries ?? [];
  const total = auditQuery.data?.total ?? 0;
  const start = total === 0 ? 0 : offset + 1;
  const end = Math.min(offset + PAGE_SIZE, total);
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < total;

  const dateOpts: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  };

  return (
    <section aria-labelledby="audit-log-heading" className="flex flex-col gap-4">
      <h2 id="audit-log-heading" className="sr-only">
        {t('ops.audit.heading')}
      </h2>

      {/* 필터 */}
      <form
        onSubmit={handleFilterSubmit}
        aria-label={t('ops.audit.heading')}
        className="flex flex-wrap items-end gap-3"
      >
        <div className={`${fieldClass} min-w-40 flex-1 sm:flex-none`}>
          <Label htmlFor="audit-filter-actor">{t('ops.audit.filterActor')}</Label>
          <Input
            id="audit-filter-actor"
            type="text"
            value={actor}
            onChange={(e) => setActor(e.target.value)}
            placeholder={t('ops.audit.noActor')}
          />
        </div>
        <div className={`${fieldClass} min-w-40 flex-1 sm:flex-none`}>
          <Label htmlFor="audit-filter-action">{t('ops.audit.filterAction')}</Label>
          <Input
            id="audit-filter-action"
            type="text"
            value={action}
            onChange={(e) => setAction(e.target.value)}
            placeholder={t('ops.audit.noAction')}
          />
        </div>
        <Button type="submit" variant="outline" size="md">
          {t('ops.audit.filterApply')}
        </Button>
      </form>

      <p aria-live="polite" className="text-sm text-muted">
        {auditQuery.isPending
          ? t('common.loading')
          : auditQuery.isError
            ? t('ops.audit.loadError')
            : t('ops.audit.total', { count: total })}
      </p>

      {auditQuery.isError && (
        <ErrorState
          message={t('ops.audit.loadError')}
          onRetry={() => void auditQuery.refetch()}
        />
      )}

      {auditQuery.isPending && (
        <div className="flex flex-col gap-2" aria-busy="true">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      )}

      {auditQuery.isSuccess && entries.length === 0 && (
        <EmptyState title={t('ops.audit.empty')} />
      )}

      {auditQuery.isSuccess && entries.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full caption-bottom text-sm" aria-label={t('ops.audit.heading')}>
            <thead>
              <tr className="border-b border-line bg-surface-2/50">
                <th scope="col" className={thClass}>{t('ops.audit.columnWhen')}</th>
                <th scope="col" className={thClass}>{t('ops.audit.columnActor')}</th>
                <th scope="col" className={thClass}>{t('ops.audit.columnAction')}</th>
                <th scope="col" className={thClass}>{t('ops.audit.columnEntity')}</th>
                <th scope="col" className={thClass}>{t('ops.audit.columnDetails')}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id} className={trClass}>
                  <td className={`${tdClass} whitespace-nowrap text-muted`}>
                    {new Date(entry.createdAt).toLocaleString(locale, dateOpts)}
                  </td>
                  <td className={`${tdClass} font-medium`}>{entry.actor}</td>
                  <td className={tdClass}>
                    <code className="rounded bg-surface-2 px-1.5 py-0.5 text-xs text-accent">
                      {entry.action}
                    </code>
                  </td>
                  <td className={`${tdClass} text-muted`}>
                    {entry.entityType}
                    {entry.entityId ? `:${entry.entityId}` : ''}
                  </td>
                  <td className={tdClass}>
                    <code className="block max-w-80 break-words whitespace-normal text-xs text-muted">
                      {formatEntryDetails(entry)}
                    </code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {auditQuery.isSuccess && total > PAGE_SIZE && (
        <nav
          aria-label={t('ops.audit.heading')}
          className="flex items-center gap-3"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
            disabled={!canPrev}
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
            {t('ops.audit.prevPage')}
          </Button>
          <span aria-live="polite" className="text-xs text-muted tabular-nums">
            {t('ops.audit.pageInfo', { start, end, total })}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
            disabled={!canNext}
          >
            {t('ops.audit.nextPage')}
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
          </Button>
        </nav>
      )}
    </section>
  );
}

export default AdminAuditTab;