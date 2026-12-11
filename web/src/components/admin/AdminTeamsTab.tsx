/**
 * 팀 탭 — 이벤트 팀 목록 + 수동 점수 조정 (FR-O).
 *
 * 팀 목록은 GET /events/:slug/teams, 점수 조정은 POST
 * /events/:slug/admin/adjust-score. 조정 성공 시 토스트 + 리더보드/팀
 * 목록 쿼리를 무효화한다.
 */
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, ApiError } from '../../api/client';
import { adminApi } from '../../api/adminClient';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { EmptyState, ErrorState, Skeleton } from '../ui/feedback';
import { Input, Label } from '../ui/field';
import { fieldClass, selectClass, tdClass, thClass, trClass } from './adminClasses';

export interface AdminTeamsTabProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 팀 탭 — 팀 테이블 + 점수 조정 폼 */
export function AdminTeamsTab({ slug }: AdminTeamsTabProps) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();

  const [teamId, setTeamId] = useState('');
  const [points, setPoints] = useState('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const teamsQuery = useQuery({
    queryKey: ['teams', slug],
    queryFn: () => api.listTeams(slug),
    enabled: slug.length > 0,
  });

  const teams = teamsQuery.data ?? [];

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting || !teamId || points.trim() === '') return;
    const parsed = Number(points);
    if (Number.isNaN(parsed)) return;
    setSubmitting(true);
    try {
      const res = await adminApi.adjustScore(slug, {
        teamId,
        points: parsed,
        reason: reason.trim(),
      });
      // teamBalance가 숫자가 아니면(객체 등) 메시지 보간에서 폴백
      const balance =
        typeof res.teamBalance === 'number' ? res.teamBalance : Number(res.teamBalance);
      const teamName = teams.find((team) => team.id === teamId)?.name ?? teamId;
      toast.success(
        Number.isNaN(balance)
          ? t('ops.score.successNoBalance', { team: teamName })
          : t('ops.score.success', { team: teamName, balance }),
      );
      setTeamId('');
      setPoints('');
      setReason('');
      // 점수 변화는 리더보드/팀 목록에 반영된다
      void queryClient.invalidateQueries({ queryKey: ['leaderboard', slug] });
      void queryClient.invalidateQueries({ queryKey: ['teams', slug] });
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('ops.score.error'),
      );
    } finally {
      setSubmitting(false);
    }
  }

  const dateOpts: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_22rem]">
      {/* 팀 목록 */}
      <section aria-labelledby="admin-teams-heading" className="flex flex-col gap-3">
        <h2 id="admin-teams-heading" className="sr-only">
          {t('admin.tabs.teams')}
        </h2>

        {teamsQuery.isError && (
          <ErrorState
            message={t('team.loadError')}
            onRetry={() => void teamsQuery.refetch()}
          />
        )}

        {teamsQuery.isPending && (
          <div className="flex flex-col gap-2" aria-busy="true">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        )}

        {teamsQuery.isSuccess && teams.length === 0 && (
          <EmptyState title={t('team.empty')} />
        )}

        {teams.length > 0 && (
          <div className="overflow-x-auto rounded-xl border border-line bg-surface">
            <table className="w-full caption-bottom text-sm">
              <thead>
                <tr className="border-b border-line bg-surface-2/50">
                  <th scope="col" className={thClass}>{t('admin.columnTeam')}</th>
                  <th scope="col" className={thClass}>{t('team.joinCode')}</th>
                  <th scope="col" className={`${thClass} text-right`}>{t('admin.columnMembers')}</th>
                  <th scope="col" className={thClass}>{t('admin.columnCreatedAt')}</th>
                </tr>
              </thead>
              <tbody>
                {teams.map((team) => (
                  <tr key={team.id} className={trClass}>
                    <td className={`${tdClass} font-medium`}>{team.name}</td>
                    <td className={tdClass}>
                      <code className="text-xs" data-testid={`team-join-code-${team.slug}`}>
                        {team.joinCode}
                      </code>
                    </td>
                    <td className={`${tdClass} text-right tabular-nums text-muted`}>
                      {team.memberCount ?? 1}
                    </td>
                    <td className={`${tdClass} text-muted`}>
                      {new Date(team.createdAt).toLocaleDateString(locale, dateOpts)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 수동 점수 조정 */}
      <Card aria-labelledby="score-adjuster-heading" className="self-start">
        <CardHeader>
          <CardTitle id="score-adjuster-heading">{t('ops.score.heading')}</CardTitle>
        </CardHeader>
        <CardContent>
          {teamsQuery.isError && (
            <p className="mb-3 text-sm text-danger" role="alert">
              {t('ops.score.loadTeamsError')}
            </p>
          )}
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            <div className={fieldClass}>
              <Label htmlFor="score-adjust-team">{t('ops.score.team')}</Label>
              <select
                id="score-adjust-team"
                className={selectClass}
                value={teamId}
                onChange={(e) => setTeamId(e.target.value)}
                required
                disabled={teamsQuery.isPending}
              >
                <option value="">{t('ops.score.teamPlaceholder')}</option>
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                  </option>
                ))}
              </select>
            </div>
            <div className={fieldClass}>
              <Label htmlFor="score-adjust-points">{t('ops.score.points')}</Label>
              <Input
                id="score-adjust-points"
                type="number"
                value={points}
                onChange={(e) => setPoints(e.target.value)}
                placeholder={t('ops.score.pointsHint')}
                required
              />
            </div>
            <div className={fieldClass}>
              <Label htmlFor="score-adjust-reason">{t('ops.score.reason')}</Label>
              <Input
                id="score-adjust-reason"
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t('ops.score.reasonPlaceholder')}
                required
                maxLength={500}
              />
            </div>
            <div>
              <Button
                type="submit"
                disabled={submitting || !teamId || points.trim() === ''}
                className="w-full"
              >
                {submitting ? t('ops.score.submitting') : t('ops.score.submit')}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

export default AdminTeamsTab;