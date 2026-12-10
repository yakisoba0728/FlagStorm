/**
 * 감사 로그 뷰어 (FR-O4) — 운영자/시스템 조치 기록 조회.
 *
 * GET /events/:slug/audit?limit&offset&actor&action 로 조회한다. 실행자/액션
 * 필터와 페이지네이션(이전/다음)을 제공한다. 항목의 before/after는 JSON
 * Details로 표시한다.
 *
 * 접근성(NFR-4): 테이블에 caption/aria-label, 로딩·결과 수는 aria-live.
 * i18n(NFR-5): 모든 문자열은 t('ops.audit.*') 키.
 */
import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { adminApi, type AuditEntry } from '../api/adminClient';
import { useI18n } from '../i18n';

const PAGE_SIZE = 20;

export interface AuditLogViewerProps {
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

/** 감사 로그 뷰어 섹션 — AdminPage에 임베드된다 */
export function AuditLogViewer({ slug }: AuditLogViewerProps) {
  const { t } = useI18n();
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

  return (
    <section className="card" aria-labelledby="audit-log-heading">
      <h2 id="audit-log-heading" className="section-heading" style={{ marginTop: 0 }}>
        {t('ops.audit.heading')}
      </h2>

      <form onSubmit={handleFilterSubmit} aria-label={t('ops.audit.heading')}>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div className="field" style={{ margin: 0 }}>
            <label htmlFor="audit-filter-actor">{t('ops.audit.filterActor')}</label>
            <input
              id="audit-filter-actor"
              type="text"
              value={actor}
              onChange={(e) => setActor(e.target.value)}
              placeholder={t('ops.audit.noActor')}
            />
          </div>
          <div className="field" style={{ margin: 0 }}>
            <label htmlFor="audit-filter-action">{t('ops.audit.filterAction')}</label>
            <input
              id="audit-filter-action"
              type="text"
              value={action}
              onChange={(e) => setAction(e.target.value)}
              placeholder={t('ops.audit.noAction')}
            />
          </div>
          <button type="submit" className="btn btn-small">
            {t('ops.audit.filterApply')}
          </button>
        </div>
      </form>

      <p aria-live="polite" style={{ margin: '0.75rem 0 0.5rem' }}>
        {auditQuery.isPending
          ? t('common.loading')
          : auditQuery.isError
            ? t('ops.audit.loadError')
            : t('ops.audit.total', { count: total })}
      </p>

      {auditQuery.isSuccess && entries.length === 0 && (
        <p className="empty-state">{t('ops.audit.empty')}</p>
      )}

      {auditQuery.isSuccess && entries.length > 0 && (
        <table className="leaderboard-table" aria-label={t('ops.audit.heading')}>
          <thead>
            <tr>
              <th scope="col">{t('ops.audit.columnWhen')}</th>
              <th scope="col">{t('ops.audit.columnActor')}</th>
              <th scope="col">{t('ops.audit.columnAction')}</th>
              <th scope="col">{t('ops.audit.columnEntity')}</th>
              <th scope="col">{t('ops.audit.columnDetails')}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id}>
                <td>{new Date(entry.createdAt).toLocaleString()}</td>
                <td>{entry.actor}</td>
                <td>
                  <code>{entry.action}</code>
                </td>
                <td>
                  {entry.entityType}
                  {entry.entityId ? `:${entry.entityId}` : ''}
                </td>
                <td>
                  <code
                    style={{
                      whiteSpace: 'normal',
                      wordBreak: 'break-word',
                      display: 'inline-block',
                      maxWidth: '320px',
                    }}
                  >
                    {formatEntryDetails(entry)}
                  </code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {auditQuery.isSuccess && total > PAGE_SIZE && (
        <nav
          aria-label={t('ops.audit.heading')}
          style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', marginTop: '0.75rem' }}
        >
          <button
            type="button"
            className="btn btn-small"
            onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
            disabled={!canPrev}
          >
            {t('ops.audit.prevPage')}
          </button>
          <span aria-live="polite">{t('ops.audit.pageInfo', { start, end, total })}</span>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
            disabled={!canNext}
          >
            {t('ops.audit.nextPage')}
          </button>
        </nav>
      )}
    </section>
  );
}

export default AuditLogViewer;