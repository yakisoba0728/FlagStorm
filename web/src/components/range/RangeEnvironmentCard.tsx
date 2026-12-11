import { useState } from 'react';
import { CheckCircle2, Circle, ExternalLink } from 'lucide-react';
import type {
  RangeEnvironment,
  RangeEnvironmentAction,
} from '../../api/rangesClient';
import { useI18n } from '../../i18n';
import { Badge, type BadgeProps } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';

/** 인스턴스 상태 → 배지 variant (의미 색: running=success, error=danger) */
const STATUS_VARIANT: Record<string, NonNullable<BadgeProps['variant']>> = {
  pending: 'warning',
  running: 'success',
  stopped: 'muted',
  destroyed: 'outline',
  error: 'danger',
};

const STATUS_LABEL_KEYS: Record<string, string> = {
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

/** 액션 → i18n 라벨 키 (reset_latest → range.actionReset_latest) */
function actionLabelKey(action: RangeEnvironmentAction): string {
  return `range.action${action.charAt(0).toUpperCase()}${action.slice(1)}`;
}

/** 액션 → 버튼 variant (파괴적 액션은 danger) */
const ACTION_VARIANT: Record<
  RangeEnvironmentAction,
  'primary' | 'secondary' | 'outline' | 'danger'
> = {
  start: 'primary',
  stop: 'secondary',
  reset: 'outline',
  reset_latest: 'outline',
  snapshot: 'outline',
  destroy: 'danger',
};

/**
 * 엔드포인트 → href. 서버(probe.ts toHttpUrl)는 `host:port` 또는 스킴 포함
 * 절대 URL을 모두 허용하므로, 스킴이 없으면 프로토콜 상대 URL로 보정한다
 * (`//http://...` 같은 이중 스킴 href 방지).
 */
export function endpointHref(endpoint: string): string {
  return /^https?:\/\//i.test(endpoint) ? endpoint : `//${endpoint}`;
}

export interface RangeEnvironmentCardProps {
  environment: RangeEnvironment;
  /** 액션 트리거 — 페이지가 API 호출 + 폴링 갱신을 담당 */
  onAction: (
    environment: RangeEnvironment,
    action: RangeEnvironmentAction,
  ) => void | Promise<void>;
  /** 현재 액션 진행 중 (버튼 비활성 + pending 라벨) */
  acting?: boolean;
  /** 액션 노출 여부 (미로그인/팀 없음이면 숨김) */
  canAct?: boolean;
}

/**
 * 레인지 환경 카드 — FR-C2: 상태 배지, 엔드포인트 링크, 목표 체크리스트 +
 * 점수, 라이프사이클 액션 버튼(키보드 접근 가능). 파괴적 액션(파기)은
 * 확인 Dialog를 거친다.
 */
export function RangeEnvironmentCard({
  environment,
  onAction,
  acting = false,
  canAct = true,
}: RangeEnvironmentCardProps) {
  const { t } = useI18n();
  const env = environment;
  const status = env.instance.status;
  const displayName = env.template?.name ?? env.instance.id;
  const [confirmDestroy, setConfirmDestroy] = useState(false);
  const completedCount = env.objectives.filter((o) => o.completed).length;

  function handleActionClick(action: RangeEnvironmentAction) {
    if (action === 'destroy') {
      setConfirmDestroy(true);
      return;
    }
    void onAction(env, action);
  }

  return (
    <>
      <Card
        className="h-full"
        aria-label={displayName}
        data-testid={`range-env-${env.instance.id}`}
      >
        <CardHeader className="flex-row items-start justify-between gap-3 pb-3">
          <CardTitle className="text-base leading-snug">{displayName}</CardTitle>
          <Badge
            variant={STATUS_VARIANT[status] ?? 'outline'}
            className="shrink-0"
            data-testid="range-env-status"
          >
            {t(STATUS_LABEL_KEYS[status] ?? 'range.statusPending')}
          </Badge>
        </CardHeader>
        <CardContent className="flex flex-col gap-3 pt-0">
          {env.template && (
            <p className="text-xs text-muted" data-testid="range-env-template">
              {t('range.templateLabel', {
                slug: env.template.slug,
                version: env.template.version,
              })}
            </p>
          )}

          {env.instance.endpoint && (
            <a
              href={endpointHref(env.instance.endpoint)}
              target="_blank"
              rel="noreferrer"
              data-testid="range-env-endpoint"
              className="inline-flex w-fit items-center gap-1.5 rounded text-sm text-accent hover:underline focus-visible:ring-2 focus-visible:ring-primary/60"
            >
              <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden />
              {t('range.endpointLabel', { endpoint: env.instance.endpoint })}
            </a>
          )}

          <section aria-label={t('range.objectivesHeading')} className="flex flex-col gap-2">
            <h4 className="text-xs font-medium uppercase tracking-wide text-muted">
              {t('range.objectivesHeading')}
            </h4>
            {env.objectives.length === 0 ? (
              <p className="text-sm text-muted">{t('range.noObjectives')}</p>
            ) : (
              <ul className="flex list-none flex-col gap-1.5 p-0">
                {env.objectives.map((o) => (
                  <li
                    key={o.id}
                    className="flex items-center gap-2 text-sm text-fg"
                    data-testid={`range-env-objective-${o.id}`}
                  >
                    {o.completed ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden />
                    ) : (
                      <Circle className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                    )}
                    <span className={o.completed ? 'text-muted line-through' : undefined}>
                      {o.title}
                    </span>
                    <Badge variant="muted" className="ml-auto shrink-0">
                      {t('range.objectivePoints', { points: o.points })}
                    </Badge>
                    {o.completed && (
                      <span className="sr-only">({t('range.objectiveCompleted')})</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <p
              className="text-xs text-muted"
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
        </CardContent>
        {canAct && (
          <CardFooter className="flex-wrap gap-2">
            {ACTIONS.map((action) => (
              <Button
                key={action}
                type="button"
                size="sm"
                variant={ACTION_VARIANT[action]}
                disabled={acting}
                aria-label={t(actionLabelKey(action))}
                data-testid={`range-env-action-${action}`}
                onClick={() => handleActionClick(action)}
              >
                {acting ? t('range.actionPending') : t(actionLabelKey(action))}
              </Button>
            ))}
          </CardFooter>
        )}
      </Card>

      {/* 파기(파괴적 액션) 확인 Dialog */}
      <Dialog open={confirmDestroy} onOpenChange={setConfirmDestroy}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('range.destroyConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('range.destroyConfirmDescription', { name: displayName })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmDestroy(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmDestroy(false);
                void onAction(env, 'destroy');
              }}
            >
              {t('range.actionDestroy')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}