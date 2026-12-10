import type { CaptureHillResponse } from '../api/hillsClient';
import { useI18n } from '../i18n';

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
 * aria-live(status)로 알림 (NFR-4).
 */
export function KingOfTheHillCaptureStatus({ result, loading = false, error = null }: KingOfTheHillCaptureStatusProps) {
  const { t } = useI18n();

  if (loading) {
    return (
      <p role="status" aria-live="polite" data-testid="koth-capture-status">
        {t('koth.capturing')}
      </p>
    );
  }

  if (error) {
    return (
      <p className="form-error" role="alert" data-testid="koth-capture-status">
        {error}
      </p>
    );
  }

  if (!result) return null;

  const points = result.scoringEvents.reduce((sum, e) => sum + e.pointsDelta, 0);

  return (
    <div role="status" aria-live="polite" data-testid="koth-capture-status">
      {result.captured ? (
        <p className="submit-feedback submit-feedback-success">
          {t('koth.captureSuccess', { reason: result.reason })}
        </p>
      ) : (
        <p className="submit-feedback submit-feedback-error">
          {t('koth.captureFailed', { reason: result.reason })}
        </p>
      )}
      {result.token && (
        <p className="challenge-meta">
          {t('koth.tokenIssued', {
            time: new Date(result.token.expiresAt).toLocaleTimeString(),
          })}
        </p>
      )}
      {points !== 0 && (
        <p className="challenge-meta">{t('koth.pointsEarned', { points })}</p>
      )}
    </div>
  );
}