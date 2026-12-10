import { useEffect, useState, type FormEvent } from 'react';
import type { HillWithState } from '../api/hillsClient';
import { useI18n } from '../i18n';

export interface KingOfTheHillCardProps {
  hill: HillWithState;
  /** 캡처 트리거 — flag_submit 조건은 flag, service_healthy는 미전달 */
  onCapture: (hill: HillWithState, flag?: string) => void | Promise<void>;
  /** 현재 캡처 진행 중 (입력/버튼 비활성 + pending 라벨) */
  capturing?: boolean;
  /** 캡처 액션 노출 여부 (미로그인/팀 없음이면 숨김) */
  canCapture?: boolean;
  /** 이벤트가 액션 불가 상태(finished/archived 등) — 캡처 입력/버튼 비활성화 */
  actionsDisabled?: boolean;
}

const STATUS_BADGE_KEY: Record<string, string> = {
  active: 'koth.statusActive',
  paused: 'koth.statusPaused',
  retired: 'koth.statusRetired',
};

/** 홀딩 시간 포맷 — h/m/s 축약 (예: 1h 5m, 3m 20s, 45s) */
export function formatHoldDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/**
 * 언덕 상태 카드 — 소유 팀, 홀딩 타이머(라이브), 캡처 횟수, 홀딩 요율과
 * 캡처 액션(flag_submit: 플래그 입력 / service_healthy: 검사 버튼).
 */
export function KingOfTheHillCard({ hill, onCapture, capturing = false, canCapture = true, actionsDisabled = false }: KingOfTheHillCardProps) {
  const { t } = useI18n();
  const [flag, setFlag] = useState('');

  // 홀딩 타이머 라이브 갱신 (소유자+시작 시각이 있을 때만 1초 틱)
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hill.state.heldSince) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hill.state.heldSince]);

  const condition = hill.captureCondition;
  const isFlagSubmit = condition?.type === 'flag_submit';
  const heldMs = hill.state.heldSince ? now - new Date(hill.state.heldSince).getTime() : null;

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const payload = flag.trim();
    if (!payload || capturing || actionsDisabled) return;
    void onCapture(hill, payload);
  }

  return (
    <article className="challenge-card" data-testid={`koth-hill-${hill.id}`}>
      <div className="modal-header" style={{ marginBottom: '0.25rem' }}>
        <h3 className="challenge-title" style={{ margin: 0 }}>
          {hill.name}
        </h3>
        <span className={hill.status === 'active' ? 'badge badge-live' : 'badge'}>
          {t(STATUS_BADGE_KEY[hill.status] ?? 'koth.statusActive')}
        </span>
      </div>

      {hill.description && <p className="challenge-meta">{hill.description}</p>}

      <p className="challenge-meta">
        <span className="chip">
          {t(
            isFlagSubmit ? 'koth.conditionFlagSubmit' : 'koth.conditionServiceHealthy',
          )}
        </span>
        <span className="chip" style={{ marginLeft: '0.25rem' }}>
          {t('koth.holdRate', { rate: hill.holdRatePerSec })}
        </span>
      </p>

      <dl className="challenge-meta" style={{ margin: '0.5rem 0' }}>
        <div>
          <dt>{t('koth.ownerLabel')}</dt>
          <dd data-testid="koth-hill-owner" aria-live="polite">
            {hill.ownerTeam?.name ?? t('koth.unclaimed')}
          </dd>
        </div>
        {heldMs !== null && (
          <div>
            <dt>{t('koth.holdingFor')}</dt>
            {/* 1초 주기 갱신 값이라 aria-live 제외 — 초 단위 announce는
                스크린리더를 과잉 점유한다 (NFR-4). 소유권 변경(dd)만 live. */}
            <dd data-testid="koth-hill-timer">
              {formatHoldDuration(heldMs)}
            </dd>
          </div>
        )}
        <div>
          <dt>{t('koth.capturedCountLabel')}</dt>
          <dd data-testid="koth-hill-captured">{hill.state.capturedCount}</dd>
        </div>
      </dl>

      {canCapture && hill.status === 'active' && (
        isFlagSubmit ? (
          <form onSubmit={handleSubmit} className="submit-row">
            <input
              type="text"
              value={flag}
              onChange={(e) => setFlag(e.target.value)}
              placeholder={t('koth.captureFlagPlaceholder')}
              aria-label={t('koth.captureFlagLabel')}
              autoComplete="off"
              disabled={capturing || actionsDisabled}
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={capturing || actionsDisabled || !flag.trim()}
            >
              {capturing ? t('koth.capturing') : t('koth.captureSubmit')}
            </button>
          </form>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            disabled={capturing || actionsDisabled}
            onClick={() => void onCapture(hill)}
          >
            {capturing ? t('koth.capturing') : t('koth.captureCheck')}
          </button>
        )
      )}
    </article>
  );
}