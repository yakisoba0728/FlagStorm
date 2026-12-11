import { useState, type FormEvent } from 'react';
import type { Challenge, Hint } from '@flagstorm/shared';
import { api, ApiError, newIdempotencyKey } from '../../api/client';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/utils';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/field';
import { MarkdownLite } from '../MarkdownLite';

interface SubmitResult {
  kind: 'success' | 'error';
  message: string;
}

export interface ChallengeDetailDialogProps {
  eventSlug: string;
  challenge: Challenge;
  /**
   * 이미 구매한 힌트 id 집합 — 페이지 레벨에서 lift (M5: 모달 재오픈 시
   * 구매 상태 유실 방지). 서버가 문제 목록에 구매 힌트를 노출하지 않아
   * 클라이언트 상태가 단일 소스이다.
   */
  purchasedHintIds: Set<string>;
  /** 힌트 구매 성공 시 (페이지가 상태 갱신 + 목록 무효화 담당) */
  onHintPurchased: (hintId: string) => void;
  onClose: () => void;
  /** 정답 제출 성공 시 (리스트 갱신용) */
  onSolved?: () => void;
}

/**
 * 문제 상세 다이얼로그: 설명(경량 마크다운), 힌트(구매 공개), 플래그 제출.
 * 제출은 REST + 멱등성 키(crypto.randomUUID) — UX-3 즉시 시각 피드백.
 * ui/dialog 프리미티브 기반 (포커스 트랩/ESC 닫기는 Radix 기본).
 */
export function ChallengeDetailDialog({
  eventSlug,
  challenge,
  purchasedHintIds,
  onHintPurchased,
  onClose,
  onSolved,
}: ChallengeDetailDialogProps) {
  const { t } = useI18n();
  const [flag, setFlag] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<SubmitResult | null>(null);
  const [buyingHintId, setBuyingHintId] = useState<string | null>(null);
  const [hintError, setHintError] = useState<string | null>(null);

  const hints: Hint[] = challenge.config?.hints ?? [];

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const payload = flag.trim();
    if (!payload || submitting) return;
    setSubmitting(true);
    setResult(null);
    try {
      const res = await api.submitFlag(eventSlug, challenge.id, {
        idempotencyKey: newIdempotencyKey(),
        payload,
      });
      if (res.submission.result === 'correct') {
        const points = res.submission.pointsAwarded ?? challenge.points;
        setResult({
          kind: 'success',
          message: res.firstBlood
            ? t('challenge.submitSuccessFirstBlood', { points })
            : t('challenge.submitSuccess', { points }),
        });
        onSolved?.();
      } else {
        setResult({ kind: 'error', message: t('challenge.submitIncorrect') });
      }
    } catch (err) {
      setResult({
        kind: 'error',
        message:
          err instanceof ApiError && err.message ? err.message : t('challenge.submitError'),
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleBuyHint(hint: Hint) {
    if (purchasedHintIds.has(hint.id) || buyingHintId !== null) return;
    setBuyingHintId(hint.id);
    setHintError(null);
    try {
      await api.buyHint(eventSlug, challenge.id, hint.id);
      // 구매 응답(제출+채점 이벤트+팀 총점) 반영을 위해 페이지에 알림 —
      // 페이지가 상태 갱신과 함께 문제 목록을 refetch한다 (M5)
      onHintPurchased(hint.id);
    } catch {
      setHintError(t('challenge.hintError'));
    } finally {
      setBuyingHintId(null);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{challenge.title}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-1.5">
            <Badge variant="accent">{challenge.category}</Badge>
            <Badge variant="muted">
              {t('board.points', { points: challenge.points })}
            </Badge>
          </DialogDescription>
        </DialogHeader>

        <div className="mt-4 flex flex-col gap-5">
          <section aria-labelledby="challenge-description-heading">
            <h3
              id="challenge-description-heading"
              className="text-sm font-semibold text-fg"
            >
              {t('challenge.description')}
            </h3>
            <div className="mt-2 space-y-2 text-sm text-muted [&_p]:m-0">
              <MarkdownLite text={challenge.description} />
            </div>
          </section>

          <section aria-labelledby="challenge-hints-heading">
            <h3 id="challenge-hints-heading" className="text-sm font-semibold text-fg">
              {t('challenge.hints')}
            </h3>
            {hints.length === 0 ? (
              <p className="mt-2 text-sm text-muted">{t('challenge.noHints')}</p>
            ) : (
              <ul className="mt-2 flex list-none flex-col gap-2 p-0">
                {hints.map((hint) => {
                  const purchased = purchasedHintIds.has(hint.id);
                  return (
                    <li
                      key={hint.id}
                      className="rounded-lg border border-line bg-surface-2/40 p-3"
                    >
                      {purchased ? (
                        <>
                          <span className="text-xs font-medium text-success">
                            {t('challenge.hintPurchased')} (−{hint.cost}{' '}
                            {t('common.points')})
                          </span>
                          <p className="mt-1 text-sm text-fg">{hint.text}</p>
                        </>
                      ) : (
                        <div className="flex items-center justify-between gap-3">
                          <span className="text-xs text-muted">
                            −{hint.cost} {t('common.points')}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={buyingHintId !== null}
                            onClick={() => void handleBuyHint(hint)}
                          >
                            {buyingHintId === hint.id
                              ? t('challenge.hintBuying')
                              : t('challenge.hintBuy', { cost: hint.cost })}
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {hintError && (
              <p className="mt-2 text-sm text-danger" role="alert">
                {hintError}
              </p>
            )}
          </section>

          <form
            onSubmit={(e) => void handleSubmit(e)}
            aria-labelledby="challenge-submit-heading"
            className="flex flex-col gap-2"
          >
            <h3
              id="challenge-submit-heading"
              className="text-sm font-semibold text-fg"
            >
              {t('challenge.submitFlag')}
            </h3>
            <div className="flex gap-2">
              <Input
                value={flag}
                onChange={(e) => setFlag(e.target.value)}
                placeholder={t('challenge.flagPlaceholder')}
                aria-label={t('challenge.submitFlag')}
                autoComplete="off"
                disabled={submitting}
              />
              <Button type="submit" disabled={submitting || !flag.trim()}>
                {submitting ? t('challenge.submitting') : t('challenge.submit')}
              </Button>
            </div>
            {result && (
              <p
                className={cn(
                  'text-sm',
                  result.kind === 'error' ? 'text-danger' : 'text-success',
                )}
                /* 성공은 polite(status), 실패는 assertive(alert) — NFR-4 */
                role={result.kind === 'error' ? 'alert' : 'status'}
                data-testid="submit-feedback"
              >
                {result.message}
              </p>
            )}
          </form>
        </div>

        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}