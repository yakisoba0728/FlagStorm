import type { ServiceStatus } from '@flagstorm/shared';
import { RotateCcw, Swords, Trash2 } from 'lucide-react';
import type { AdService } from '../../api/servicesClient';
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

/** 서비스 상태 → i18n 라벨 키 */
const STATUS_LABEL_KEYS: Record<ServiceStatus, string> = {
  stopped: 'ad.statusStopped',
  starting: 'ad.statusStarting',
  running: 'ad.statusRunning',
  unhealthy: 'ad.statusUnhealthy',
  stopped_by_user: 'ad.statusStoppedByUser',
};

/** 서비스 상태 → 배지 variant (의미 색: running=success, stopped=muted, error=danger) */
const STATUS_VARIANT: Record<ServiceStatus, NonNullable<BadgeProps['variant']>> = {
  running: 'success',
  starting: 'accent',
  stopped: 'muted',
  stopped_by_user: 'muted',
  unhealthy: 'danger',
};

type Health = 'up' | 'down' | 'unknown';

/** 헬스 인디케이터 — 마지막 결정적 체크 결과 (lastCheckOk) 기반 */
function healthOf(service: AdService): Health {
  if (service.lastCheckOk === true) return 'up';
  if (service.lastCheckOk === false) return 'down';
  return 'unknown';
}

const HEALTH_VARIANT: Record<Health, NonNullable<BadgeProps['variant']>> = {
  up: 'success',
  down: 'danger',
  unknown: 'outline',
};

export interface AdServiceCardProps {
  service: AdService;
  /** 관리 액션(재시작/삭제/공격) 표시 여부 — 서버가 세밀한 권한을 강제한다 */
  canManage: boolean;
  /** 진행 중(재시작/삭제 요청) — 버튼 비활성화 */
  busy?: boolean;
  /** 이벤트가 액션 불가 상태(finished/archived 등) — 관리 버튼 비활성화 */
  actionsDisabled?: boolean;
  onRestart?: (service: AdService) => void;
  onDelete?: (service: AdService) => void;
  onAttack?: (service: AdService) => void;
}

/**
 * A&D 서비스 카드 (FR-A6): 이름/소유 팀/프로토콜:포트/상태/헬스 인디케이터/
 * 가중치/재시작 횟수 표시 + 관리 액션. 카드 버튼은 키보드로 접근 가능하다.
 */
export function AdServiceCard({
  service,
  canManage,
  busy = false,
  actionsDisabled = false,
  onRestart,
  onDelete,
  onAttack,
}: AdServiceCardProps) {
  const { t } = useI18n();
  const health = healthOf(service);

  return (
    <Card
      className="h-full transition-colors hover:border-primary/40"
      aria-label={service.name}
      data-testid={`ad-service-${service.id}`}
    >
      <CardHeader className="flex-row items-start justify-between gap-3 pb-3">
        <CardTitle className="text-base leading-snug">{service.name}</CardTitle>
        <Badge variant={STATUS_VARIANT[service.status]} className="shrink-0">
          {t(STATUS_LABEL_KEYS[service.status])}
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-2.5 pt-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="accent">
            {service.protocol}:{service.internalPort}
          </Badge>
          {service.teamSlug && <Badge variant="muted">{service.teamSlug}</Badge>}
          <Badge
            variant={HEALTH_VARIANT[health]}
            aria-live="polite"
            data-testid="ad-service-health"
          >
            {t(`ad.health.${health}`)}
          </Badge>
        </div>
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
          <span>
            {t('ad.attackWeight')}: {service.weights.attack}
          </span>
          <span>
            {t('ad.defenseWeight')}: {service.weights.defense}
          </span>
          <span>{t('ad.restartCount', { count: service.restartCount })}</span>
        </p>
        {service.lastCheckAt && (
          <p className="text-xs text-muted">
            {t('ad.lastCheck', { time: new Date(service.lastCheckAt).toLocaleString() })}
          </p>
        )}
      </CardContent>
      {canManage && (
        <CardFooter className="flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            disabled={busy || actionsDisabled}
            onClick={() => onAttack?.(service)}
          >
            <Swords className="h-3.5 w-3.5" aria-hidden />
            {t('ad.attackButton')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy || actionsDisabled}
            onClick={() => onRestart?.(service)}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
            {t('ad.restart')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="danger"
            disabled={busy || actionsDisabled}
            onClick={() => onDelete?.(service)}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden />
            {t('ad.delete')}
          </Button>
        </CardFooter>
      )}
    </Card>
  );
}