import { useEffect, useState, type FormEvent } from 'react';
import type { HillWithState } from '../../api/hillsClient';
import { Flag, HeartPulse } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Badge, type BadgeProps } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { Input } from '../ui/field';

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

const STATUS_VARIANT: Record<string, NonNullable<BadgeProps['variant']>> = {
  active: 'success',
  paused: 'warning',
  retired: 'muted',
};

const STATUS_BADGE_KEY: Record<string, string> = {
  active: 'koth.statusActive',
  paused: 'koth.statusPaused',
  retired: 'koth.statusRetired',
};

/** 언덕 설정의 로테이션 필드 (Hill.config에서 안전 추출) */
interface HillRotation {
  enabled?: boolean;
  intervalMin?: number;
}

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
 * 언덕 상태 카드 — 점령 중/보유 팀, 홀딩 타이머(라이브), 캡처 횟수,
 * 다음 전환(로테이션) 예약, 홀딩 요율과 캡처 액션
 * (flag_submit: 플래그 입력 / service_healthy: 검사 버튼).
 */
export function KingOfTheHillCard({
  hill,
  onCapture,
  capturing = false,
  canCapture = true,
  actionsDisabled = false,
}: KingOfTheHillCardProps) {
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
  const heldMs = hill.state.heldSince
    ? now - new Date(hill.state.heldSince).getTime()
    : null;
  const rotation = (hill.config as { rotation?: HillRotation }).rotation;
  const showRotation =
    rotation?.enabled === true &&
    typeof rotation.intervalMin === 'number' &&
    Number.isFinite(rotation.intervalMin);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const payload = flag.trim();
    if (!payload || capturing || actionsDisabled) return;
    void onCapture(hill, payload);
  }

  return (
    <Card className="h-full" data-testid={`koth-hill-${hill.id}`}>
      <CardHeader className="flex-row items-start justify-between gap-2 pb-3">
        <CardTitle className="text-base leading-snug">{hill.name}</CardTitle>
        <Badge variant={STATUS_VARIANT[hill.status] ?? 'muted'} className="shrink-0">
          {t(STATUS_BADGE_KEY[hill.status] ?? 'koth.statusActive')}
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 pt-0">
        {hill.description && <p className="text-sm text-muted">{hill.description}</p>}

        <div className="flex flex-wrap gap-1.5">
          <Badge variant={isFlagSubmit ? 'default' : 'accent'}>
            {isFlagSubmit ? (
              <Flag className="h-3 w-3" aria-hidden />
            ) : (
              <HeartPulse className="h-3 w-3" aria-hidden />
            )}
            {t(
              isFlagSubmit ? 'koth.conditionFlagSubmit' : 'koth.conditionServiceHealthy',
            )}
          </Badge>
          <Badge variant="muted">
            {t('koth.holdRate', { rate: hill.holdRatePerSec })}
          </Badge>
        </div>

        <dl className="grid grid-cols-2 gap-x-3 gap-y-2.5">
          <div>
            <dt className="text-xs text-muted">{t('koth.ownerLabel')}</dt>
            <dd
              data-testid="koth-hill-owner"
              aria-live="polite"
              className="mt-0.5 flex items-center gap-1.5 text-sm font-medium text-fg"
            >
              {hill.ownerTeam ? (
                <>
                  <Badge variant="success">{t('koth.occupied')}</Badge>
                  <span className="truncate">{hill.ownerTeam.name}</span>
                </>
              ) : (
                <span className="text-muted">{t('koth.unclaimed')}</span>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted">{t('koth.holdingFor')}</dt>
            <dd data-testid="koth-hill-timer" className="mt-0.5 text-sm font-medium tabular-nums text-fg">
              {heldMs !== null ? formatHoldDuration(heldMs) : '—'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted">{t('koth.capturedCountLabel')}</dt>
            <dd
              data-testid="koth-hill-captured"
              className="mt-0.5 text-sm font-medium tabular-nums text-fg"
            >
              {hill.state.capturedCount}
            </dd>
          </div>
          {showRotation && rotation?.intervalMin !== undefined && (
            <div>
              <dt className="text-xs text-muted">{t('koth.nextTransitionLabel')}</dt>
              <dd
                data-testid="koth-hill-next-transition"
                className="mt-0.5 text-sm font-medium text-fg"
              >
                {t('koth.rotationInfo', { interval: rotation.intervalMin })}
              </dd>
            </div>
          )}
        </dl>

        {canCapture && hill.status === 'active' && (
          isFlagSubmit ? (
            <form onSubmit={handleSubmit} className="flex gap-2">
              <Input
                value={flag}
                onChange={(e) => setFlag(e.target.value)}
                placeholder={t('koth.captureFlagPlaceholder')}
                aria-label={t('koth.captureFlagLabel')}
                autoComplete="off"
                disabled={capturing || actionsDisabled}
              />
              <Button
                type="submit"
                disabled={capturing || actionsDisabled || !flag.trim()}
                className="shrink-0"
              >
                {capturing ? t('koth.capturing') : t('koth.captureSubmit')}
              </Button>
            </form>
          ) : (
            <Button
              type="button"
              disabled={capturing || actionsDisabled}
              onClick={() => void onCapture(hill)}
              className="self-start"
            >
              {capturing ? t('koth.capturing') : t('koth.captureCheck')}
            </Button>
          )
        )}
      </CardContent>
    </Card>
  );
}