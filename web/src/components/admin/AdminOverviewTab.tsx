/**
 * 개요 탭 — 대회 상태 제어 + 공지 발행/최근 공지 + 통계 대시보드.
 *
 * 상태 전이는 EVENT_STATUS_TRANSITIONS(공유 계약)로 제한하고, 뮤테이션
 * 결과는 토스트(sonner)로 알린다. 공지 발행 성공 시 폼을 리셋한다.
 */
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  EVENT_STATUS_TRANSITIONS,
  type Announcement,
  type Event,
  type EventStatus,
} from '@flagstorm/shared';
import { api, ApiError } from '../../api/client';
import { useI18n } from '../../i18n';
import { eventStatusLabelKey } from '../eventStatus';
import { Badge, type BadgeProps } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { EmptyState, ErrorState, Skeleton } from '../ui/feedback';
import { Input, Label, Textarea } from '../ui/field';
import { fieldClass, selectClass } from './adminClasses';
import { AdminStatsPanel } from './AdminStatsPanel';

const PRIORITIES = ['info', 'important', 'urgent'] as const;
type Priority = (typeof PRIORITIES)[number];

/** 공지 우선순위 → 배지 variant (의미 색: 정보=중립, 중요=주의, 긴급=위험) */
const PRIORITY_VARIANT: Record<Priority, NonNullable<BadgeProps['variant']>> = {
  info: 'outline',
  important: 'warning',
  urgent: 'danger',
};

/** 대회 상태 → 배지 variant (AdminPage/HomePage와 동일 매핑) */
const STATUS_VARIANT: Record<string, NonNullable<BadgeProps['variant']>> = {
  draft: 'outline',
  published: 'accent',
  live: 'success',
  scoring: 'warning',
  finished: 'muted',
  archived: 'muted',
};

function priorityKey(priority: string): string {
  return `admin.priority${priority.charAt(0).toUpperCase()}${priority.slice(1)}`;
}

export interface AdminOverviewTabProps {
  /** 관리 대상 대회 (AdminPage의 이벤트 쿼리 캐시 공유) */
  event: Event;
}

/** 개요 탭 — 상태 제어 + 공지 + 통계 */
export function AdminOverviewTab({ event }: AdminOverviewTabProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const slug = event.slug;

  const [announcementTitle, setAnnouncementTitle] = useState('');
  const [announcementBody, setAnnouncementBody] = useState('');
  const [announcementPriority, setAnnouncementPriority] = useState<Priority>('info');
  const [announcementSubmitting, setAnnouncementSubmitting] = useState(false);

  const announcementsQuery = useQuery({
    queryKey: ['announcements', slug],
    queryFn: () => api.listAnnouncements(slug),
    enabled: slug.length > 0,
  });

  const announcements: Announcement[] = announcementsQuery.data ?? [];

  async function handleStatusChange(next: EventStatus) {
    if (next === event.status) return;
    try {
      await api.updateEventStatus(slug, next);
      toast.success(t('admin.statusChanged'));
      void queryClient.invalidateQueries({ queryKey: ['event', slug] });
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('admin.statusChangeError'),
      );
    }
  }

  async function handleAnnouncementSubmit(formEvent: FormEvent) {
    formEvent.preventDefault();
    if (announcementSubmitting || !announcementTitle.trim()) return;
    setAnnouncementSubmitting(true);
    try {
      await api.createAnnouncement(slug, {
        title: announcementTitle.trim(),
        body: announcementBody,
        priority: announcementPriority,
      });
      setAnnouncementTitle('');
      setAnnouncementBody('');
      setAnnouncementPriority('info');
      toast.success(t('admin.announcementSent'));
      void queryClient.invalidateQueries({ queryKey: ['announcements', slug] });
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('admin.saveError'),
      );
    } finally {
      setAnnouncementSubmitting(false);
    }
  }

  const statusOptions: EventStatus[] = [event.status, ...EVENT_STATUS_TRANSITIONS[event.status]];

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 lg:grid-cols-2">
        {/* 대회 상태 제어 (FR-O1) */}
        <Card aria-labelledby="admin-status-heading">
          <CardHeader>
            <CardTitle id="admin-status-heading">{t('admin.eventStatus')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className={fieldClass}>
              <Label htmlFor="event-status-select">{t('admin.eventStatus')}</Label>
              <select
                id="event-status-select"
                className={selectClass}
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
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs uppercase tracking-wide text-muted">
                {t('admin.eventStatus')}
              </span>
              <Badge variant={STATUS_VARIANT[event.status] ?? 'default'}>
                {t(eventStatusLabelKey(event.status))}
              </Badge>
              <span className="text-xs text-muted">
                {EVENT_STATUS_TRANSITIONS[event.status]
                  .map((next) => t(eventStatusLabelKey(next)))
                  .join(' · ') || '—'}
              </span>
            </div>
          </CardContent>
        </Card>

        {/* 공지 발행 (FR-O2) */}
        <Card aria-labelledby="admin-announcements-heading">
          <CardHeader>
            <CardTitle id="admin-announcements-heading">{t('admin.announcements')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <form onSubmit={handleAnnouncementSubmit} className="flex flex-col gap-3">
              <div className={fieldClass}>
                <Label htmlFor="announcement-title">{t('admin.announcementTitle')}</Label>
                <Input
                  id="announcement-title"
                  type="text"
                  value={announcementTitle}
                  onChange={(e) => setAnnouncementTitle(e.target.value)}
                  required
                />
              </div>
              <div className={fieldClass}>
                <Label htmlFor="announcement-body">{t('admin.announcementBody')}</Label>
                <Textarea
                  id="announcement-body"
                  value={announcementBody}
                  onChange={(e) => setAnnouncementBody(e.target.value)}
                  rows={3}
                />
              </div>
              <div className={fieldClass}>
                <Label htmlFor="announcement-priority">{t('admin.announcementPriority')}</Label>
                <select
                  id="announcement-priority"
                  className={selectClass}
                  value={announcementPriority}
                  onChange={(e) => setAnnouncementPriority(e.target.value as Priority)}
                >
                  {PRIORITIES.map((priority) => (
                    <option key={priority} value={priority}>
                      {t(priorityKey(priority))}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <Button type="submit" disabled={announcementSubmitting || !announcementTitle.trim()}>
                  {t('admin.publishAnnouncement')}
                </Button>
              </div>
            </form>

            {/* 최근 공지 (최대 5건) */}
            {announcementsQuery.isError ? (
              <ErrorState
                message={t('common.error')}
                onRetry={() => void announcementsQuery.refetch()}
              />
            ) : announcementsQuery.isPending ? (
              <Skeleton className="h-16 w-full" />
            ) : announcements.length > 0 ? (
              <ul className="flex list-none flex-col gap-2 p-0" aria-label={t('admin.announcements')}>
                {announcements.slice(0, 5).map((announcement) => (
                  <li
                    key={announcement.id}
                    className="rounded-lg border border-line bg-surface-2/50 px-3 py-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <strong className="truncate text-sm text-fg">{announcement.title}</strong>
                      <Badge variant={PRIORITY_VARIANT[announcement.priority] ?? 'outline'}>
                        {t(priorityKey(announcement.priority))}
                      </Badge>
                    </div>
                    {announcement.body && (
                      <p className="mt-1 line-clamp-2 text-xs text-muted">{announcement.body}</p>
                    )}
                  </li>
                ))}
              </ul>
            ) : null}
          </CardContent>
        </Card>
      </div>

      {/* 통계 대시보드 (FR-O3) */}
      <AdminStatsPanel slug={slug} />
    </div>
  );
}

export default AdminOverviewTab;