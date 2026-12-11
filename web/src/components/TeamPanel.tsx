import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Users } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { cn } from '../lib/utils';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardHeader } from './ui/card';
import { Input, Label } from './ui/field';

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
 *
 * 구조: 외부 골격(section/Card/헤딩)은 인증 상태와 무관하게 안정적으로
 * 유지하고 내용만 조건부 렌더한다 — AuthContext의 user가 비동기로
 * resolve되며 루트 요소가 교체되면 참조가 낡은 노드를 잡는 테스트/
 * 스크린리더 갱신 문제가 생긴다.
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
    <section aria-labelledby="team-panel-heading">
      <Card>
        <CardHeader className="pb-3">
          <h2
            id="team-panel-heading"
            className="text-base font-semibold tracking-tight text-fg"
          >
            {t('team.heading')}
          </h2>
        </CardHeader>
        <CardContent
          className={cn(
            'pt-0',
            user ? 'flex flex-col gap-4' : 'text-sm text-muted',
          )}
        >
          {user ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <form
                  onSubmit={(e) => void handleCreate(e)}
                  aria-label={t('team.createHeading')}
                  className="flex flex-col gap-2"
                >
                  <Label htmlFor="team-create-name">{t('team.teamName')}</Label>
                  <Input
                    id="team-create-name"
                    value={teamName}
                    onChange={(e) => setTeamName(e.target.value)}
                    placeholder={t('team.teamNamePlaceholder')}
                    required
                    maxLength={100}
                  />
                  <Button
                    type="submit"
                    className="self-start"
                    disabled={submitting !== null || !teamName.trim()}
                  >
                    {submitting === 'create' ? t('team.creating') : t('team.createSubmit')}
                  </Button>
                </form>

                <form
                  onSubmit={(e) => void handleJoin(e)}
                  aria-label={t('team.joinHeading')}
                  className="flex flex-col gap-2"
                >
                  <Label htmlFor="team-join-code">{t('team.joinCode')}</Label>
                  <Input
                    id="team-join-code"
                    value={joinCode}
                    onChange={(e) => setJoinCode(e.target.value)}
                    placeholder={t('team.joinCodePlaceholder')}
                    maxLength={32}
                    required
                  />
                  <Button
                    type="submit"
                    variant="secondary"
                    className="self-start"
                    disabled={submitting !== null || !joinCode.trim()}
                  >
                    {submitting === 'join' ? t('team.joining') : t('team.joinSubmit')}
                  </Button>
                </form>
              </div>

              {message && (
                <p
                  className={cn(
                    'text-sm',
                    message.kind === 'ok' ? 'text-success' : 'text-danger',
                  )}
                  role={message.kind === 'ok' ? 'status' : 'alert'}
                >
                  {message.text}
                </p>
              )}

              {teamsQuery.isPending && (
                <p className="text-sm text-muted">{t('common.loading')}</p>
              )}
              {teamsQuery.isError && (
                <p className="text-sm text-danger">{t('team.loadError')}</p>
              )}
              {teamsQuery.isSuccess && teams.length === 0 && (
                <p className="text-sm text-muted">{t('team.empty')}</p>
              )}

              {teams.length > 0 && (
                <ul className="grid list-none gap-2 p-0 sm:grid-cols-2 lg:grid-cols-3">
                  {teams.map((team) => (
                    <li
                      key={team.id}
                      className="rounded-lg border border-line bg-surface-2/40 px-3 py-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-fg">
                          <Users className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
                          <span className="truncate">{team.name}</span>
                        </span>
                        {myTeamIds.includes(team.id) && (
                          <Badge variant="success" className="shrink-0">
                            {t('team.myTeamBadge')}
                          </Badge>
                        )}
                      </div>
                      <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                        <span>{t('team.members', { count: team.memberCount ?? 1 })}</span>
                        <span>
                          {t('team.joinCode')}:{' '}
                          <code
                            data-testid={`team-join-code-${team.slug}`}
                            className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-fg"
                          >
                            {team.joinCode}
                          </code>
                        </span>
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p>
              {t('team.loginPrompt')}{' '}
              <Link
                to="/login"
                className="font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-primary/60"
              >
                {t('nav.login')}
              </Link>{' '}
              /{' '}
              <Link
                to="/register"
                className="font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-primary/60"
              >
                {t('nav.register')}
              </Link>
            </p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}