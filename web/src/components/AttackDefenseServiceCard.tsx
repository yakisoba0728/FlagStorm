import type { ServiceStatus } from '@flagstorm/shared';
import type { AdService } from '../api/servicesClient';
import { useI18n } from '../i18n';

const STATUS_LABEL_KEYS: Record<ServiceStatus, string> = {
  stopped: 'ad.statusStopped',
  starting: 'ad.statusStarting',
  running: 'ad.statusRunning',
  unhealthy: 'ad.statusUnhealthy',
  stopped_by_user: 'ad.statusStoppedByUser',
};

type Health = 'up' | 'down' | 'unknown';

/** 헬스 인디케이터 — 마지막 결정적 체크 결과 (lastCheckOk) 기반 */
function healthOf(service: AdService): Health {
  if (service.lastCheckOk === true) return 'up';
  if (service.lastCheckOk === false) return 'down';
  return 'unknown';
}

export interface AttackDefenseServiceCardProps {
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
export function AttackDefenseServiceCard({
  service,
  canManage,
  busy = false,
  actionsDisabled = false,
  onRestart,
  onDelete,
  onAttack,
}: AttackDefenseServiceCardProps) {
  const { t } = useI18n();
  const health = healthOf(service);

  return (
    <article className="card ad-service-card" aria-label={service.name}>
      <header className="ad-service-head">
        <span className="ad-service-name">{service.name}</span>
        <span className={`badge ad-status-${service.status}`}>
          {t(STATUS_LABEL_KEYS[service.status])}
        </span>
      </header>
      <p className="ad-service-meta">
        <span className="chip">
          {service.protocol}:{service.internalPort}
        </span>
        {service.teamSlug && <span className="chip">{service.teamSlug}</span>}
        <span
          className={`ad-health ad-health-${health}`}
          aria-live="polite"
        >
          {t(`ad.health.${health}`)}
        </span>
      </p>
      <p className="ad-service-meta">
        <span>
          {t('ad.attackWeight')}: {service.weights.attack}
        </span>
        <span>
          {t('ad.defenseWeight')}: {service.weights.defense}
        </span>
        <span>{t('ad.restartCount', { count: service.restartCount })}</span>
      </p>
      {service.lastCheckAt && (
        <p className="ad-service-lastcheck">
          {t('ad.lastCheck', { time: new Date(service.lastCheckAt).toLocaleString() })}
        </p>
      )}
      {canManage && (
        <footer className="ad-service-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={busy || actionsDisabled}
            onClick={() => onRestart?.(service)}
          >
            {t('ad.restart')}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={busy || actionsDisabled}
            onClick={() => onDelete?.(service)}
          >
            {t('ad.delete')}
          </button>
          <button
            type="button"
            className="btn btn-small btn-primary"
            disabled={busy || actionsDisabled}
            onClick={() => onAttack?.(service)}
          >
            {t('ad.attackButton')}
          </button>
        </footer>
      )}
    </article>
  );
}