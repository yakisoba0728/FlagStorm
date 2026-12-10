import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { EVENT_STATUS_TRANSITIONS, type Challenge, type EventStatus } from '@flagstorm/shared';
import { api, ApiError } from '../api/client';
import { useI18n } from '../i18n';
import { ChallengeForm } from '../components/ChallengeForm';
import { PhaseEditor } from '../components/PhaseEditor';
import { RulesEditor } from '../components/RulesEditor';
import { ScoreAdjuster } from '../components/ScoreAdjuster';
import { AuditLogViewer } from '../components/AuditLogViewer';
import { BackupRestorePanel } from '../components/BackupRestorePanel';
import { EventImportPanel } from '../components/EventImportPanel';
import { UserRoleManager } from '../components/UserRoleManager';
import { StatsDashboard } from '../components/StatsDashboard';
import { BulkChallengeImport } from '../components/BulkChallengeImport';
import { eventStatusLabelKey } from '../components/eventStatus';

const PRIORITIES = ['info', 'important', 'urgent'] as const;

/** 운영자 화면: 문제 CRUD, 공지 발행, 이벤트 상태 전이 (FR-O1/O2) */
export default function AdminPage() {
  const { slug = '' } = useParams<{ slug: string }>();
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const [editing, setEditing] = useState<Challenge | null | 'new'>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [announcementTitle, setAnnouncementTitle] = useState('');
  const [announcementBody, setAnnouncementBody] = useState('');
  const [announcementPriority, setAnnouncementPriority] = useState<(typeof PRIORITIES)[number]>('info');
  const [announcementSubmitting, setAnnouncementSubmitting] = useState(false);
  const [announcementMessage, setAnnouncementMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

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

  const announcementsQuery = useQuery({
    queryKey: ['announcements', slug],
    queryFn: () => api.listAnnouncements(slug),
    enabled: slug.length > 0,
  });

  const event = eventQuery.data;

  function invalidateAll() {
    void queryClient.invalidateQueries({ queryKey: ['challenges', slug] });
    void queryClient.invalidateQueries({ queryKey: ['event', slug] });
  }

  async function handleStatusChange(next: EventStatus) {
    setStatusMessage(null);
    try {
      await api.updateEventStatus(slug, next);
      setStatusMessage({ kind: 'ok', text: t('admin.statusChanged') });
      void queryClient.invalidateQueries({ queryKey: ['event', slug] });
    } catch (err) {
      setStatusMessage({
        kind: 'error',
        text: err instanceof ApiError && err.message ? err.message : t('admin.statusChangeError'),
      });
    }
  }

  async function handleAnnouncementSubmit(formEvent: FormEvent) {
    formEvent.preventDefault();
    if (announcementSubmitting || !announcementTitle.trim()) return;
    setAnnouncementSubmitting(true);
    setAnnouncementMessage(null);
    try {
      await api.createAnnouncement(slug, {
        title: announcementTitle.trim(),
        body: announcementBody,
        priority: announcementPriority,
      });
      setAnnouncementTitle('');
      setAnnouncementBody('');
      setAnnouncementPriority('info');
      setAnnouncementMessage({ kind: 'ok', text: t('admin.announcementSent') });
      void queryClient.invalidateQueries({ queryKey: ['announcements', slug] });
    } catch (err) {
      setAnnouncementMessage({
        kind: 'error',
        text: err instanceof ApiError && err.message ? err.message : t('admin.saveError'),
      });
    } finally {
      setAnnouncementSubmitting(false);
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

  if (eventQuery.isPending || !event) {
    return <p>{t('common.loading')}</p>;
  }

  const statusOptions: EventStatus[] = [
    event.status,
    ...EVENT_STATUS_TRANSITIONS[event.status],
  ];

  const challenges = challengesQuery.data ?? [];
  const showForm = editing !== null;
  const formInitial = editing === 'new' ? null : editing;

  return (
    <div>
      <div className="modal-header" style={{ marginBottom: '0.5rem' }}>
        <h1 className="page-heading" style={{ marginBottom: 0 }}>
          {t('admin.heading')} — {event.name}
        </h1>
        <Link to={`/events/${event.slug}`} className="btn btn-small">
          {t('board.heading')}
        </Link>
      </div>

      <div className="admin-grid">
        {/* 이벤트 상태 제어 */}
        <section className="card" aria-labelledby="admin-status-heading">
          <h2 id="admin-status-heading" className="section-heading" style={{ marginTop: 0 }}>
            {t('admin.eventStatus')}
          </h2>
          <div className="field">
            <label htmlFor="event-status-select">{t('admin.eventStatus')}</label>
            <select
              id="event-status-select"
              value={event.status}
              onChange={(e) => void handleStatusChange(e.target.value as EventStatus)}
            >
              {statusOptions.map((status) => (
                <option key={status} value={status}>
                  {t(eventStatusLabelKey(status))}
                </option>
              ))}
            </select>
          </div>
          {statusMessage && (
            <p
              className={statusMessage.kind === 'ok' ? 'message-ok' : 'message-error'}
              /* 오류는 assertive(alert), 성공은 polite(status) — TeamPanel 패턴 통일 */
              role={statusMessage.kind === 'ok' ? 'status' : 'alert'}
            >
              {statusMessage.text}
            </p>
          )}
        </section>

        {/* 공지 발행 */}
        <section className="card" aria-labelledby="admin-announcements-heading">
          <h2 id="admin-announcements-heading" className="section-heading" style={{ marginTop: 0 }}>
            {t('admin.announcements')}
          </h2>
          <form onSubmit={handleAnnouncementSubmit}>
            <div className="field">
              <label htmlFor="announcement-title">{t('admin.announcementTitle')}</label>
              <input
                id="announcement-title"
                type="text"
                value={announcementTitle}
                onChange={(e) => setAnnouncementTitle(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="announcement-body">{t('admin.announcementBody')}</label>
              <textarea
                id="announcement-body"
                value={announcementBody}
                onChange={(e) => setAnnouncementBody(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="announcement-priority">{t('admin.announcementPriority')}</label>
              <select
                id="announcement-priority"
                value={announcementPriority}
                onChange={(e) =>
                  setAnnouncementPriority(e.target.value as (typeof PRIORITIES)[number])
                }
              >
                {PRIORITIES.map((priority) => (
                  <option key={priority} value={priority}>
                    {t(`admin.priority${priority.charAt(0).toUpperCase()}${priority.slice(1)}`)}
                  </option>
                ))}
              </select>
            </div>
            {announcementMessage && (
              <p
                className={announcementMessage.kind === 'ok' ? 'message-ok' : 'message-error'}
                role={announcementMessage.kind === 'ok' ? 'status' : 'alert'}
              >
                {announcementMessage.text}
              </p>
            )}
            <button type="submit" className="btn btn-primary" disabled={announcementSubmitting}>
              {t('admin.publishAnnouncement')}
            </button>
          </form>

          {announcementsQuery.data && announcementsQuery.data.length > 0 && (
            <ul className="hint-list" style={{ marginTop: '1rem' }}>
              {announcementsQuery.data.slice(0, 5).map((announcement) => (
                <li key={announcement.id} className="hint-item">
                  <strong>{announcement.title}</strong>
                  <span className="hint-cost" style={{ marginLeft: '0.5rem' }}>
                    {t(
                      `admin.priority${announcement.priority.charAt(0).toUpperCase()}${announcement.priority.slice(1)}`,
                    )}
                  </span>
                  <p style={{ margin: '0.3rem 0 0' }}>{announcement.body}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* 문제 관리 */}
      <section aria-labelledby="admin-challenges-heading">
        <h2 id="admin-challenges-heading" className="section-heading">
          {t('admin.challenges')}
        </h2>

        {challengesQuery.isPending && <p>{t('common.loading')}</p>}

        {challenges.length === 0 && !showForm && (
          <div className="card">
            <p style={{ margin: '0 0 0.75rem' }}>{t('admin.noChallenges')}</p>
            <button type="button" className="btn btn-primary" onClick={() => setEditing('new')}>
              + {t('admin.newChallenge')}
            </button>
          </div>
        )}

        {challenges.length > 0 && (
          <ul className="card-grid" style={{ marginBottom: '1rem' }}>
            {challenges.map((challenge) => (
              <li key={challenge.id} className="card">
                <div className="challenge-head">
                  <strong>{challenge.title}</strong>
                  <span className="chip">{t('board.points', { points: challenge.points })}</span>
                </div>
                <p className="challenge-meta" style={{ margin: '0.4rem 0 0.6rem' }}>
                  <span>{challenge.category}</span>
                  <span className={`badge${challenge.status === 'published' ? ' badge-live' : ''}`}>
                    {/* NFR-5: 로케일 라벨 (admin.challengeStatusDraft/Published/Hidden/Archived) */}
                    {t(
                      `admin.challengeStatus${challenge.status.charAt(0).toUpperCase()}${challenge.status.slice(1)}`,
                    )}
                  </span>
                </p>
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => setEditing(challenge)}
                  aria-label={`${t('common.edit')} ${challenge.title}`}
                >
                  {t('common.edit')}
                </button>
              </li>
            ))}
          </ul>
        )}

        {!showForm && challenges.length > 0 && (
          <button type="button" className="btn btn-primary" onClick={() => setEditing('new')}>
            + {t('admin.newChallenge')}
          </button>
        )}

        {showForm && (
          <ChallengeForm
            key={formInitial?.id ?? 'new'}
            eventSlug={event.slug}
            initial={formInitial}
            onSaved={() => {
              setEditing(null);
              invalidateAll();
            }}
            onCancel={() => setEditing(null)}
          />
        )}
      </section>

      {/* M4 (T8): 하이브리드 페이즈 에디터 — 페이즈 목록/모드 바인딩/집계 미리보기 */}
      <section aria-labelledby="admin-phases-heading" style={{ marginTop: '1rem' }}>
        <h2 id="admin-phases-heading" className="section-heading">
          {t('phase.heading')}
        </h2>
        <PhaseEditor slug={event.slug} />
      </section>

      {/* M4 (T8): 커스텀 채점 규칙 에디터 + 시뮬레이터 (FR-CU4) */}
      <section aria-labelledby="admin-rules-heading" style={{ marginTop: '1rem' }}>
        <h2 id="admin-rules-heading" className="section-heading">
          {t('rule.heading')}
        </h2>
        <RulesEditor slug={event.slug} />
      </section>

      {/* 운영자 도구 (FR-O1..O4, FR-U1..U3, FR-P3) — 최종 제품 리뷰 기반 */}
      <section aria-labelledby="admin-ops-heading" style={{ marginTop: '1.5rem' }}>
        <h2 id="admin-ops-heading" className="section-heading">
          {t('ops.heading')}
        </h2>

        <div className="admin-grid">
          {/* FR-O3: 통계 대시보드 */}
          <StatsDashboard slug={event.slug} />
          {/* 수동 점수 조정 */}
          <ScoreAdjuster slug={event.slug} />
          {/* FR-O5: 백업/복구 */}
          <BackupRestorePanel slug={event.slug} />
          {/* FR-U2: 사용자 역할 관리 (플랫폼 스코프) */}
          <UserRoleManager />
        </div>

        {/* FR-P3: 이벤트 JSON 가져오기 */}
        <div style={{ marginTop: '1rem' }}>
          <EventImportPanel slug={event.slug} />
        </div>

        {/* 문제 대량 가져오기 (리뷰 §3) */}
        <div style={{ marginTop: '1rem' }}>
          <BulkChallengeImport slug={event.slug} />
        </div>

        {/* FR-O4: 감사 로그 뷰어 */}
        <div style={{ marginTop: '1rem' }}>
          <AuditLogViewer slug={event.slug} />
        </div>
      </section>
    </div>
  );
}