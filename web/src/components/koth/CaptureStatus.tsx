import type { CaptureHillResponse } from '../../api/hillsClient';
import { Loader2 } from 'lucide-react';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/utils';

export interface KingOfTheHillCaptureStatusProps {
  /** 마지막 캡처 응답 (없으면 null) */
  result: CaptureHillResponse | null;
  /** 캡처 요청 진행 중 */
  loading?: boolean;
  /** 캡처 요청 오류 메시지 (네트워크/4xx 등) */
  error?: string | null;
}

/**
 * 캡처 결과 표시 — 성공/미캡처(사유), 발급 토큰, 채점 이벤트 요약을
 * aria-live(status)로 알림 (NFR-4). 오류는 assertive(alert).
 */
export function KingOfTheHillCaptureStatus({
  result,
  loading = false,
  error = null,
}: KingOfTheHillCaptureStatusProps) {
  const { t } = useI18n();

  if (loading) {
    return (
      <p
        role="status"
        aria-live="polite"
        data-testid="koth-capture-status"
        className="flex items-center gap-2 text-sm text-muted"
      >
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        {t('koth.capturing')}
      </p>
    );
  }

  if (error) {
    return (
      <p role="alert" data-testid="koth-capture-status" className="text-sm text-danger">
        {error}
      </p>
    );
  }

  if (!result) return null;

  const points = result.scoringEvents.reduce((sum, e) => sum + e.pointsDelta, 0);

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="koth-capture-status"
      className="flex flex-col gap-1 rounded-xl border border-line bg-surface px-4 py-3"
    >
      <p
        className={cn(
          'text-sm font-medium',
          result.captured ? 'text-success' : 'text-danger',
        )}
      >
        {result.captured
          ? t('koth.captureSuccess', { reason: result.reason })
          : t('koth.captureFailed', { reason: result.reason })}
      </p>
      {result.token && (
        <p className="text-xs text-muted">
          {t('koth.tokenIssued', {
            time: new Date(result.token.expiresAt).toLocaleTimeString(),
          })}
        </p>
      )}
      {points !== 0 && (
        <p className="text-xs font-medium text-success">
          {t('koth.pointsEarned', { points })}
        </p>
      )}
    </div>
  );
}