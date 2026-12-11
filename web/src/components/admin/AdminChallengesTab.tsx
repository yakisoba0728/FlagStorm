/**
 * 챌린지 탭 — 문제 테이블(CRUD) + 대량 가져오기.
 *
 * 목록은 GET /events/:slug/challenges, 생성/수정은 다이얼로그 폼, 삭제는
 * 확인 다이얼로그(파괴적 뮤테이션) 후 토스트로 알린다.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Pencil, Plus, Trash2, Upload } from 'lucide-react';
import type { Challenge, ChallengeStatus } from '@flagstorm/shared';
import { api, ApiError } from '../../api/client';
import { useI18n } from '../../i18n';
import { Badge, type BadgeProps } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { EmptyState, ErrorState, Skeleton } from '../ui/feedback';
import { AdminBulkImportForm } from './AdminBulkImportForm';
import { AdminChallengeForm } from './AdminChallengeForm';
import { tdClass, thClass, trClass } from './adminClasses';

/** 문제 상태 → 배지 variant (의미 색 일관성) */
const CHALLENGE_STATUS_VARIANT: Record<ChallengeStatus, NonNullable<BadgeProps['variant']>> = {
  draft: 'outline',
  published: 'success',
  hidden: 'warning',
  archived: 'muted',
};

function challengeStatusKey(status: ChallengeStatus): string {
  return `admin.challengeStatus${status.charAt(0).toUpperCase()}${status.slice(1)}`;
}

export interface AdminChallengesTabProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 챌린지 탭 — 문제 관리 테이블 + 생성/수정/삭제/대량 가져오기 */
export function AdminChallengesTab({ slug }: AdminChallengesTabProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  /** 편집 대상 — null=닫힘, 'new'=생성, Challenge=수정 */
  const [editing, setEditing] = useState<Challenge | null | 'new'>(null);
  /** 삭제 확인 중인 문제 */
  const [deleting, setDeleting] = useState<Challenge | null>(null);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);
  const [showBulkImport, setShowBulkImport] = useState(false);

  const challengesQuery = useQuery({
    queryKey: ['challenges', slug],
    queryFn: () => api.listChallenges(slug),
    enabled: slug.length > 0,
  });

  const challenges = challengesQuery.data ?? [];

  function invalidateChallenges() {
    void queryClient.invalidateQueries({ queryKey: ['challenges', slug] });
  }

  async function handleDelete() {
    if (!deleting || deleteSubmitting) return;
    setDeleteSubmitting(true);
    try {
      await api.deleteChallenge(slug, deleting.id);
      toast.success(t('admin.deleted'));
      setDeleting(null);
      invalidateChallenges();
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('admin.saveError'),
      );
    } finally {
      setDeleteSubmitting(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {/* 툴바 — 카운트 + 대량 가져오기 + 새 문제 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted" aria-live="polite">
          {challengesQuery.isSuccess
            ? t('admin.challengeCount', { count: challenges.length })
            : challengesQuery.isPending
              ? t('common.loading')
              : ''}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setShowBulkImport(true)}>
            <Upload className="h-3.5 w-3.5" aria-hidden />
            {t('admin.bulkImport')}
          </Button>
          <Button size="sm" onClick={() => setEditing('new')}>
            <Plus className="h-3.5 w-3.5" aria-hidden />
            {t('admin.newChallenge')}
          </Button>
        </div>
      </div>

      {challengesQuery.isError && (
        <ErrorState
          message={t('common.error')}
          onRetry={() => void challengesQuery.refetch()}
        />
      )}

      {challengesQuery.isPending && (
        <div className="flex flex-col gap-2" aria-busy="true">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </div>
      )}

      {challengesQuery.isSuccess && challenges.length === 0 && (
        <EmptyState
          title={t('admin.noChallenges')}
          action={
            <Button onClick={() => setEditing('new')}>
              <Plus className="h-4 w-4" aria-hidden />
              {t('admin.newChallenge')}
            </Button>
          }
        />
      )}

      {challenges.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full caption-bottom text-sm">
            <thead>
              <tr className="border-b border-line bg-surface-2/50">
                <th scope="col" className={thClass}>{t('admin.challengeTitle')}</th>
                <th scope="col" className={thClass}>{t('admin.challengeSlug')}</th>
                <th scope="col" className={thClass}>{t('admin.challengeCategory')}</th>
                <th scope="col" className={`${thClass} text-right`}>{t('admin.challengePoints')}</th>
                <th scope="col" className={thClass}>{t('admin.challengeStatus')}</th>
                <th scope="col" className={`${thClass} text-right`}>{t('admin.columnSolves')}</th>
                <th scope="col" className={`${thClass} text-right`}>{t('admin.columnActions')}</th>
              </tr>
            </thead>
            <tbody>
              {challenges.map((challenge) => (
                <tr key={challenge.id} className={trClass}>
                  <td className={`${tdClass} font-medium`}>{challenge.title}</td>
                  <td className={`${tdClass} text-muted`}>
                    <code className="text-xs">{challenge.slug}</code>
                  </td>
                  <td className={tdClass}>{challenge.category}</td>
                  <td className={`${tdClass} text-right tabular-nums`}>{challenge.points}</td>
                  <td className={tdClass}>
                    <Badge variant={CHALLENGE_STATUS_VARIANT[challenge.status] ?? 'outline'}>
                      {t(challengeStatusKey(challenge.status))}
                    </Badge>
                  </td>
                  <td className={`${tdClass} text-right tabular-nums text-muted`}>
                    {typeof challenge.solveCount === 'number' ? challenge.solveCount : '—'}
                  </td>
                  <td className={`${tdClass} text-right`}>
                    <div className="flex justify-end gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setEditing(challenge)}
                        aria-label={`${t('common.edit')} ${challenge.title}`}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden />
                        {t('common.edit')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-danger hover:bg-danger/10 hover:text-danger"
                        onClick={() => setDeleting(challenge)}
                        aria-label={`${t('admin.deleteChallenge')} ${challenge.title}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                        {t('common.delete')}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* 문제 생성/수정 다이얼로그 */}
      <Dialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editing === 'new' ? t('admin.newChallenge') : t('admin.editChallenge')}
            </DialogTitle>
          </DialogHeader>
          {editing !== null && (
            <AdminChallengeForm
              key={editing === 'new' ? 'new' : editing.id}
              eventSlug={slug}
              initial={editing === 'new' ? null : editing}
              onSaved={() => {
                setEditing(null);
                invalidateChallenges();
                toast.success(t('admin.challengeSaved'));
              }}
              onCancel={() => setEditing(null)}
            />
          )}
        </DialogContent>
      </Dialog>

      {/* 문제 삭제 확인 다이얼로그 (파괴적) */}
      <Dialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !deleteSubmitting) setDeleting(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('admin.deleteChallenge')}</DialogTitle>
            <DialogDescription>
              {deleting ? t('admin.deleteChallengeConfirm', { title: deleting.title }) : ''}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setDeleting(null)}
              disabled={deleteSubmitting}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={() => void handleDelete()}
              disabled={deleteSubmitting}
            >
              <Trash2 className="h-4 w-4" aria-hidden />
              {deleteSubmitting ? t('common.loading') : t('common.delete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 대량 가져오기 다이얼로그 */}
      <Dialog
        open={showBulkImport}
        onOpenChange={(open) => {
          if (!open) setShowBulkImport(false);
        }}
      >
        <DialogContent className="max-h-[85vh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('ops.challengeImport.heading')}</DialogTitle>
          </DialogHeader>
          <AdminBulkImportForm slug={slug} onImported={() => setShowBulkImport(false)} />
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default AdminChallengesTab;