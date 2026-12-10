import { useId, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Event } from '@flagstorm/shared';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { CreateEventModal } from '../components/CreateEventModal';
import { STATUS_BADGE_CLASS, eventStatusLabelKey } from '../components/eventStatus';

/** 목록 응답에 포함될 수 있는 파생 카운트 필드 (없으면 미표시) */
type EventWithCounts = Event & { teamCount?: number; solveCount?: number };

function EventCard({ event }: { event: EventWithCounts }) {
  const { t, locale } = useI18n();
  const nameId = useId();
  const statusLabel = t(eventStatusLabelKey(event.status));

  const dateOpts: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  };
  const start = event.startsAt
    ? new Date(event.startsAt).toLocaleDateString(locale, dateOpts)
    : null;
  const end = event.endsAt ? new Date(event.endsAt).toLocaleDateString(locale, dateOpts) : null;
  let schedule: string;
  if (start && end)
    schedule = `${t('home.scheduleFrom', { start })} · ${t('home.scheduleTo', { end })}`;
  else if (start) schedule = t('home.scheduleFrom', { start });
  else if (end) schedule = t('home.scheduleTo', { end });
  else schedule = t('home.scheduleTbd');

  return (
    <li>
      {/* 링크 이름 간소화 (P3): 이름만 accessible name으로, 모드/일정/카운트는
          카드 내용으로 유지 (전체 텍스트가 링크 이름을 차지하지 않도록) */}
      <Link
        to={`/events/${event.slug}`}
        className="card event-card"
        aria-labelledby={nameId}
      >
        <span className="event-meta">
          <strong id={nameId}>{event.name}</strong>
          <span className={STATUS_BADGE_CLASS[event.status]}>{statusLabel}</span>
        </span>
        <span className="event-meta">
          {event.modes.map((mode) => (
            <span key={mode} className="chip">
              {t(`home.modes.${mode}`)}
            </span>
          ))}
        </span>
        <span className="event-schedule">{schedule}</span>
        {(typeof event.teamCount === 'number' || typeof event.solveCount === 'number') && (
          <span className="event-counts">
            {typeof event.teamCount === 'number' && (
              <span>{t('home.teamsCount', { count: event.teamCount })}</span>
            )}
            {typeof event.solveCount === 'number' && (
              <span>{t('home.solvedCount', { count: event.solveCount })}</span>
            )}
          </span>
        )}
      </Link>
    </li>
  );
}

/** 대회 홈 (UX-1): 대회 목록 + 인증 사용자는 대회 생성 */
export default function HomePage() {
  const { t } = useI18n();
  const { user } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [showCreate, setShowCreate] = useState(false);

  const { data: events, isPending, isError } = useQuery({
    queryKey: ['events'],
    queryFn: api.listEvents,
  });

  return (
    <div>
      <h1 className="page-heading">{t('home.heading')}</h1>
      <p className="page-subheading">{t('home.subheading')}</p>

      {user && (
        <p>
          <button type="button" className="btn btn-primary" onClick={() => setShowCreate(true)}>
            + {t('home.createEvent')}
          </button>
        </p>
      )}

      {isPending && <p>{t('common.loading')}</p>}
      {isError && <p className="form-error">{t('common.error')}</p>}

      {events && events.length === 0 && (
        <p className="empty-state">{t('home.emptyEvents')}</p>
      )}

      {events && events.length > 0 && (
        <ul className="card-grid">
          {events.map((event) => (
            <EventCard key={event.id} event={event as EventWithCounts} />
          ))}
        </ul>
      )}

      {showCreate && user && (
        <CreateEventModal
          onClose={() => setShowCreate(false)}
          onCreated={(created) => {
            setShowCreate(false);
            // 홈 목록 캐시 갱신 (L5) — 복귀 시 새 대회가 즉시 보인다
            void queryClient.invalidateQueries({ queryKey: ['events'] });
            navigate(`/events/${created.slug}`);
          }}
        />
      )}
    </div>
  );
}