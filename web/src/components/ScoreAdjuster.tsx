/**
 * 수동 점수 조정 (운영자) — FR-O 운영 도구.
 *
 * 팀을 선택하고 점수(음수 가능)와 사유를 입력해 POST
 * /events/:slug/admin/adjust-score 로 조정한다. 응답의 teamBalance(조정 후
 * 총점)를 성공 메시지에 표시한다.
 *
 * 접근성(NFR-4): 모든 입력에 라벨, 결과 메시지는 aria-live(role=status/alert).
 * i18n(NFR-5): 모든 문자열은 t('ops.score.*') 키.
 */
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import { adminApi } from '../api/adminClient';
import { useI18n } from '../i18n';

export interface ScoreAdjusterProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 팀 점수 조정 섹션 — AdminPage에 임베드된다 */
export function ScoreAdjuster({ slug }: ScoreAdjusterProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const [teamId, setTeamId] = useState('');
  const [points, setPoints] = useState('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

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
    setMessage(null);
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
      setMessage({
        kind: 'ok',
        text: Number.isNaN(balance)
          ? t('ops.score.successNoBalance', { team: teamName })
          : t('ops.score.success', { team: teamName, balance }),
      });
      setTeamId('');
      setPoints('');
      setReason('');
      // 점수 변화는 리더보드/팀 목록에 반영된다
      void queryClient.invalidateQueries({ queryKey: ['leaderboard', slug] });
      void queryClient.invalidateQueries({ queryKey: ['teams', slug] });
    } catch (err) {
      setMessage({
        kind: 'error',
        text:
          err instanceof ApiError && err.message
            ? err.message
            : t('ops.score.error'),
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="card" aria-labelledby="score-adjuster-heading">
      <h2 id="score-adjuster-heading" className="section-heading" style={{ marginTop: 0 }}>
        {t('ops.score.heading')}
      </h2>

      {teamsQuery.isError && <p className="form-error">{t('ops.score.loadTeamsError')}</p>}

      <form onSubmit={handleSubmit}>
        <div className="field">
          <label htmlFor="score-adjust-team">{t('ops.score.team')}</label>
          <select
            id="score-adjust-team"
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

        <div className="field">
          <label htmlFor="score-adjust-points">{t('ops.score.points')}</label>
          <input
            id="score-adjust-points"
            type="number"
            value={points}
            onChange={(e) => setPoints(e.target.value)}
            placeholder={t('ops.score.pointsHint')}
            required
          />
        </div>

        <div className="field">
          <label htmlFor="score-adjust-reason">{t('ops.score.reason')}</label>
          <input
            id="score-adjust-reason"
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('ops.score.reasonPlaceholder')}
            required
            maxLength={500}
          />
        </div>

        {message && (
          <p
            className={message.kind === 'ok' ? 'field-error' : 'form-error'}
            role={message.kind === 'ok' ? 'status' : 'alert'}
            style={message.kind === 'ok' ? { color: 'var(--success)' } : undefined}
          >
            {message.text}
          </p>
        )}

        <button
          type="submit"
          className="btn btn-primary"
          disabled={submitting || !teamId || points.trim() === ''}
        >
          {submitting ? t('ops.score.submitting') : t('ops.score.submit')}
        </button>
      </form>
    </section>
  );
}

export default ScoreAdjuster;