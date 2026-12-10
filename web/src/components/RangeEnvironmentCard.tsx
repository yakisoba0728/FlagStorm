import type { RangeEnvironment, RangeEnvironmentAction } from '../api/rangesClient';
import { useI18n } from '../i18n';

export interface RangeEnvironmentCardProps {
  environment: RangeEnvironment;
  /** 액션 트리거 — 페이지가 API 호출 + 폴링 갱신을 담당 */
  onAction: (environment: RangeEnvironment, action: RangeEnvironmentAction) => void | Promise<void>;
  /** 현재 액션 진행 중 (버튼 비활성 + pending 라벨) */
  acting?: boolean;
  /** 액션 노출 여부 (미로그인/팀 없음이면 숨김) */
  canAct?: boolean;
}

const STATUS_BADGE_KEY: Record<string, string> = {
  pending: 'range.statusPending',
  running: 'range.statusRunning',
  stopped: 'range.statusStopped',
  destroyed: 'range.statusDestroyed',
  error: 'range.statusError',
};

const ACTIONS: RangeEnvironmentAction[] = [
  'start',
  'stop',
  'reset',
  'reset_latest',
  'snapshot',
  'destroy',
];

/**
 * 엔드포인트 → href. 서버(probe.ts toHttpUrl)는 `host:port` 또는 스킴 포함
 * 절대 URL을 모두 허용하므로, 스킴이 없으면 프로토콜 상대 URL로 보정한다
 * (`//http://...` 같은 이중 스킴 href 방지).
 */
export function endpointHref(endpoint: string): string {
  return /^https?:\/\//i.test(endpoint) ? endpoint : `//${endpoint}`;
}

/**
 * 레인지 환경 카드 — FR-C2: 상태 배지, 엔드포인트 링크, 목표 체크리스트 +
 * 점수, 라이프사이클 액션 버튼(키보드 접근 가능, aria-label).
 */
export function RangeEnvironmentCard({
  environment,
  onAction,
  acting = false,
  canAct = true,
}: RangeEnvironmentCardProps) {
  const { t } = useI18n();
  const env = environment;
  const statusKey = STATUS_BADGE_KEY[env.instance.status] ?? 'range.statusPending';
  const completedCount = env.objectives.filter((o) => o.completed).length;

  return (
    <article
      className="challenge-card"
      data-testid={`range-env-${env.instance.id}`}
      aria-labelledby={`range-env-title-${env.instance.id}`}
    >
      <div className="modal-header" style={{ marginBottom: '0.25rem' }}>
        <h3 className="challenge-title" id={`range-env-title-${env.instance.id}`} style={{ margin: 0 }}>
          {env.template?.name ?? env.instance.id}
        </h3>
        <span className={env.instance.status === 'running' ? 'badge badge-live' : 'badge'} data-testid="range-env-status">
          {t(statusKey)}
        </span>
      </div>

      {env.template && (
        <p className="challenge-meta" data-testid="range-env-template">
          {t('range.templateLabel', {
            slug: env.template.slug,
            version: env.template.version,
          })}
        </p>
      )}

      {env.instance.endpoint && (
        <p className="challenge-meta">
          <a
            href={endpointHref(env.instance.endpoint)}
            target="_blank"
            rel="noreferrer"
            data-testid="range-env-endpoint"
          >
            {t('range.endpointLabel', { endpoint: env.instance.endpoint })}
          </a>
        </p>
      )}

      <section aria-label={t('range.objectivesHeading')}>
        {env.objectives.length === 0 ? (
          <p className="challenge-meta">{t('range.noObjectives')}</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: '0.5rem 0' }}>
            {env.objectives.map((o) => (
              <li key={o.id} data-testid={`range-env-objective-${o.id}`}>
                <span aria-hidden="true">{o.completed ? '✓ ' : '○ '}</span>
                {o.title}
                <span className="chip" style={{ marginLeft: '0.25rem' }}>
                  {t('range.objectivePoints', { points: o.points })}
                </span>
                {o.completed && (
                  <span className="visually-hidden"> ({t('range.objectiveCompleted')})</span>
                )}
              </li>
            ))}
          </ul>
        )}
        <p
          className="challenge-meta"
          data-testid="range-env-progress"
          data-completed={completedCount}
          data-total={env.objectives.length}
          data-score={env.rangeScore}
        >
          {t('range.objectivesProgress', {
            completed: completedCount,
            total: env.objectives.length,
          })}
          {' · '}
          {t('range.rangeScore', { score: env.rangeScore })}
        </p>
      </section>

      {canAct && (
        <div style={{ display: 'flex', gap: '0.25rem', flexWrap: 'wrap', marginTop: '0.5rem' }}>
          {ACTIONS.map((action) => (
            <button
              key={action}
              type="button"
              className="btn btn-small"
              disabled={acting}
              aria-label={t(`range.action${action.charAt(0).toUpperCase()}${action.slice(1)}`)}
              data-testid={`range-env-action-${action}`}
              onClick={() => void onAction(env, action)}
            >
              {acting ? t('range.actionPending') : t(`range.action${action.charAt(0).toUpperCase()}${action.slice(1)}`)}
            </button>
          ))}
        </div>
      )}
    </article>
  );
}