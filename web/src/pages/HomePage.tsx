import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { Event } from '@flagstorm/shared';
import { CalendarDays, Plus, Trophy, Users } from 'lucide-react';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { eventStatusLabelKey } from '../components/eventStatus';
import { Badge, type BadgeProps } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '../components/ui/card';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/feedback';
import { CreateEventDialog } from '../components/CreateEventDialog';

/** 목록 응답에 포함될 수 있는 파생 카운트 필드 (없으면 미표시) */
type EventWithCounts = Event & { teamCount?: number; solveCount?: number };

/** 대회 상태 → 배지 variant (의미 색 일관성) */
const STATUS_VARIANT: Record<string, NonNullable<BadgeProps['variant']>> = {
  draft: 'outline',
  published: 'accent',
  live: 'success',
  scoring: 'warning',
  finished: 'muted',
  archived: 'muted',
};

function EventCard({ event }: { event: EventWithCounts }) {
  const { t, locale } = useI18n();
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
    <Card className="group transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-lg hover:shadow-primary/5">
      <Link to={`/events/${event.slug}`} className="block rounded-xl focus-visible:ring-2 focus-visible:ring-primary/60">
        <CardHeader className="flex-row items-start justify-between gap-3 pb-3">
          <CardTitle className="text-base leading-snug group-hover:text-primary">
            {event.name}
          </CardTitle>
          <Badge variant={STATUS_VARIANT[event.status] ?? 'outline'} className="shrink-0">
            {statusLabel}
          </Badge>
        </CardHeader>
        <CardContent className="flex flex-col gap-3 pt-0">
          <div className="flex flex-wrap gap-1.5">
            {event.modes.map((mode) => (
              <Badge key={mode} variant="accent">
                {t(`home.modes.${mode}`)}
              </Badge>
            ))}
          </div>
          <div className="flex flex-col gap-1.5 text-xs text-muted">
            <span className="flex items-center gap-1.5">
              <CalendarDays className="h-3.5 w-3.5 shrink-0" aria-hidden />
              {schedule}
            </span>
            {(typeof event.teamCount === 'number' || typeof event.solveCount === 'number') && (
              <span className="flex items-center gap-3">
                {typeof event.teamCount === 'number' && (
                  <span className="flex items-center gap-1.5">
                    <Users className="h-3.5 w-3.5" aria-hidden />
                    {t('home.teamsCount', { count: event.teamCount })}
                  </span>
                )}
                {typeof event.solveCount === 'number' && (
                  <span className="flex items-center gap-1.5">
                    <Trophy className="h-3.5 w-3.5" aria-hidden />
                    {t('home.solvedCount', { count: event.solveCount })}
                  </span>
                )}
              </span>
            )}
          </div>
        </CardContent>
      </Link>
    </Card>
  );
}

/** 대회 홈 — 대회 목록 그리드 + 인증 사용자 대회 생성 */
export default function HomePage() {
  const { t } = useI18n();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [showCreate, setShowCreate] = useState(false);

  const {
    data: events,
    isPending,
    isError,
    refetch,
  } = useQuery({
    queryKey: ['events'],
    queryFn: api.listEvents,
  });

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-fg">
            {t('home.heading')}
          </h1>
          <p className="mt-1 text-sm text-muted">{t('home.subheading')}</p>
        </div>
        {user && (
          <Button onClick={() => setShowCreate(true)}>
            <Plus className="h-4 w-4" aria-hidden />
            {t('home.createEvent')}
          </Button>
        )}
      </div>

      {isPending && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <Card key={i} className="p-5">
              <Skeleton className="h-5 w-3/4" />
              <Skeleton className="mt-3 h-4 w-1/2" />
              <Skeleton className="mt-4 h-3 w-2/3" />
            </Card>
          ))}
        </div>
      )}

      {isError && (
        <ErrorState message={t('common.error')} onRetry={() => void refetch()} />
      )}

      {events && events.length === 0 && (
        <EmptyState
          title={t('home.emptyEvents')}
          action={
            user ? (
              <Button onClick={() => setShowCreate(true)}>
                <Plus className="h-4 w-4" aria-hidden />
                {t('home.createEvent')}
              </Button>
            ) : undefined
          }
        />
      )}

      {events && events.length > 0 && (
        <ul className="grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
          {events.map((event) => (
            <li key={event.id}>
              <EventCard event={event as EventWithCounts} />
            </li>
          ))}
        </ul>
      )}

      <CreateEventDialog
        open={showCreate}
        onClose={() => setShowCreate(false)}
        onCreated={(slug) => {
          void refetch();
          navigate(`/events/${slug}`);
        }}
      />
    </div>
  );
}