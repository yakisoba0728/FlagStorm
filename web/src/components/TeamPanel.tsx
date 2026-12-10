import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';

export interface TeamPanelProps {
  slug: string;
}

/**
 * 이벤트 팀 패널 (FR-CU3): 팀 생성/참가 폼 + 팀 목록.
 *
 * 서버 계약 (server/src/api/teams.ts):
 * - 생성: POST /events/:slug/teams {name} — 슬러그/조인 코드는 서버가 자동
 *   생성하고 생성자는 captain 멤버가 된다.
 * - 참가: POST /events/:slug/teams/join {joinCode} — 코드는 서버가
 *   trim+대문자 정규화한다.
 *
 * "내 팀" 배지는 생성/참가 성공 시 로컬 상태로 추적한다 (별도 내 팀
 * 조회 API가 없음). 목록 재조회로 멤버 수는 서버 기준으로 갱신된다.
 */
export function TeamPanel({ slug }: TeamPanelProps) {
  const { t } = useI18n();
  const { user } = useAuth();
  const queryClient = useQueryClient();

  const [teamName, setTeamName] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [submitting, setSubmitting] = useState<'create' | 'join' | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [myTeamIds, setMyTeamIds] = useState<string[]>([]);

  const teamsQuery = useQuery({
    queryKey: ['teams', slug],
    queryFn: () => api.listTeams(slug),
    // 팀 목록 API는 인증 필요 (서버 preHandler: requireAuth)
    enabled: slug.length > 0 && user != null,
  });

  if (!user) {
    return (
      <section className="card" aria-labelledby="team-panel-heading">
        <h2 id="team-panel-heading" className="section-heading" style={{ marginTop: 0 }}>
          {t('team.heading')}
        </h2>
        <p style={{ margin: 0 }}>
          {t('team.loginPrompt')}{' '}
          <Link to="/login">{t('nav.login')}</Link> / <Link to="/register">{t('nav.register')}</Link>
        </p>
      </section>
    );
  }

  function markMyTeam(teamId: string) {
    setMyTeamIds((prev) => (prev.includes(teamId) ? prev : [...prev, teamId]));
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    if (submitting || !teamName.trim()) return;
    setSubmitting('create');
    setMessage(null);
    try {
      const team = await api.createTeam(slug, { name: teamName.trim() });
      setTeamName('');
      markMyTeam(team.id);
      setMessage({ kind: 'ok', text: t('team.created', { name: team.name }) });
      await queryClient.invalidateQueries({ queryKey: ['teams', slug] });
    } catch (err) {
      setMessage({
        kind: 'error',
        text: err instanceof ApiError && err.message ? err.message : t('team.error'),
      });
    } finally {
      setSubmitting(null);
    }
  }

  async function handleJoin(event: FormEvent) {
    event.preventDefault();
    if (submitting || !joinCode.trim()) return;
    setSubmitting('join');
    setMessage(null);
    try {
      const team = await api.joinTeam(slug, { joinCode: joinCode.trim() });
      setJoinCode('');
      markMyTeam(team.id);
      setMessage({ kind: 'ok', text: t('team.joined', { name: team.name }) });
      await queryClient.invalidateQueries({ queryKey: ['teams', slug] });
    } catch (err) {
      setMessage({
        kind: 'error',
        text: err instanceof ApiError && err.message ? err.message : t('team.error'),
      });
    } finally {
      setSubmitting(null);
    }
  }

  const teams = teamsQuery.data ?? [];

  return (
    <section className="card" aria-labelledby="team-panel-heading">
      <h2 id="team-panel-heading" className="section-heading" style={{ marginTop: 0 }}>
        {t('team.heading')}
      </h2>

      <div className="admin-grid">
        <form onSubmit={handleCreate} aria-label={t('team.createHeading')}>
          <h3 className="section-heading">{t('team.createHeading')}</h3>
          <div className="field">
            <label htmlFor="team-create-name">{t('team.teamName')}</label>
            <input
              id="team-create-name"
              type="text"
              value={teamName}
              onChange={(e) => setTeamName(e.target.value)}
              placeholder={t('team.teamNamePlaceholder')}
              required
              maxLength={100}
            />
          </div>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting !== null || !teamName.trim()}
          >
            {submitting === 'create' ? t('team.creating') : t('team.createSubmit')}
          </button>
        </form>

        <form onSubmit={handleJoin} aria-label={t('team.joinHeading')}>
          <h3 className="section-heading">{t('team.joinHeading')}</h3>
          <div className="field">
            <label htmlFor="team-join-code">{t('team.joinCode')}</label>
            <input
              id="team-join-code"
              type="text"
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value)}
              placeholder={t('team.joinCodePlaceholder')}
              maxLength={32}
              required
            />
          </div>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting !== null || !joinCode.trim()}
          >
            {submitting === 'join' ? t('team.joining') : t('team.joinSubmit')}
          </button>
        </form>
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

      {teamsQuery.isPending && <p>{t('common.loading')}</p>}
      {teamsQuery.isError && <p className="form-error">{t('team.loadError')}</p>}
      {teamsQuery.isSuccess && teams.length === 0 && (
        <p className="empty-state">{t('team.empty')}</p>
      )}

      {teams.length > 0 && (
        <ul className="card-grid" style={{ margin: '1rem 0 0', padding: 0, listStyle: 'none' }}>
          {teams.map((team) => (
            <li key={team.id} className="card">
              <div className="challenge-head">
                <strong>{team.name}</strong>
                {myTeamIds.includes(team.id) && (
                  <span className="badge badge-live">{t('team.myTeamBadge')}</span>
                )}
              </div>
              <p className="challenge-meta" style={{ margin: '0.4rem 0 0' }}>
                <span>{t('team.members', { count: team.memberCount ?? 1 })}</span>
                <span>
                  {t('team.joinCode')}:{' '}
                  <code data-testid={`team-join-code-${team.slug}`}>{team.joinCode}</code>
                </span>
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}