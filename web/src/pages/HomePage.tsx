import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { Event } from '@flagstorm/shared';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { CreateEventModal } from '../components/CreateEventModal';

/** 목록 응답에 포함될 수 있는 파생 카운트 필드 (없으면 미표시) */
type EventWithCounts = Event & { teamCount?: number; solveCount?: number };

const STATUS_BADGE_CLASS: Record<Event['status'], string> = {
  draft: 'badge badge-draft',
  published: 'badge',
  live: 'badge badge-live',
  scoring: 'badge badge-live',
  finished: 'badge badge-finished',
  archived: 'badge badge-archived',
};

function EventCard({ event }: { event: EventWithCounts }) {
  const { t, locale } = useI18n();
  const statusLabel = t(
    `home.status${event.status.charAt(0).toUpperCase()}${event.status.slice(1)}`,
  );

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
      <Link to={`/events/${event.slug}`} className="card event-card">
        <span className="event-meta">
          <strong>{event.name}</strong>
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
            navigate(`/events/${created.slug}`);
          }}
        />
      )}
    </div>
  );
}