import { useState, type FormEvent } from 'react';
import type { Challenge, Hint } from '@flagstorm/shared';
import { api, ApiError, newIdempotencyKey } from '../api/client';
import { useI18n } from '../i18n';
import { MarkdownLite } from './MarkdownLite';
import { Modal } from './Modal';

interface SubmitResult {
  kind: 'success' | 'error';
  message: string;
}

export interface ChallengeModalProps {
  eventSlug: string;
  challenge: Challenge;
  onClose: () => void;
  /** 정답 제출 성공 시 (리스트 갱신용) */
  onSolved?: () => void;
}

/**
 * 문제 상세 모달: 설명(경량 마크다운), 힌트(구매 공개), 플래그 제출.
 * 제출은 REST + 멱등성 키(crypto.randomUUID) — UX-3 즉시 시각 피드백.
 */
export function ChallengeModal({ eventSlug, challenge, onClose, onSolved }: ChallengeModalProps) {
  const { t } = useI18n();
  const [flag, setFlag] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<SubmitResult | null>(null);
  const [purchasedHints, setPurchasedHints] = useState<Set<string>>(new Set());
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
    if (purchasedHints.has(hint.id) || buyingHintId !== null) return;
    setBuyingHintId(hint.id);
    setHintError(null);
    try {
      await api.buyHint(eventSlug, challenge.id, hint.id);
      setPurchasedHints((prev) => new Set(prev).add(hint.id));
    } catch {
      setHintError(t('challenge.hintError'));
    } finally {
      setBuyingHintId(null);
    }
  }

  return (
    <Modal title={challenge.title} onClose={onClose}>
      <p className="challenge-meta" style={{ marginTop: 0 }}>
        <span className="badge">{challenge.category}</span>{' '}
        <span className="chip">{t('board.points', { points: challenge.points })}</span>
      </p>

      <section aria-labelledby="challenge-description-heading">
        <h3 id="challenge-description-heading" className="section-heading" style={{ marginTop: '1rem' }}>
          {t('challenge.description')}
        </h3>
        <MarkdownLite text={challenge.description} />
      </section>

      <section aria-labelledby="challenge-hints-heading">
        <h3 id="challenge-hints-heading" className="section-heading">
          {t('challenge.hints')}
        </h3>
        {hints.length === 0 ? (
          <p className="empty-state" style={{ padding: '0.5rem 0' }}>
            {t('challenge.noHints')}
          </p>
        ) : (
          <ul className="hint-list">
            {hints.map((hint) => {
              const purchased = purchasedHints.has(hint.id);
              return (
                <li key={hint.id} className="hint-item">
                  {purchased ? (
                    <>
                      <span className="hint-cost">
                        {t('challenge.hintPurchased')} (−{hint.cost} {t('common.points')})
                      </span>
                      <p style={{ margin: '0.3rem 0 0' }}>{hint.text}</p>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={buyingHintId !== null}
                      onClick={() => handleBuyHint(hint)}
                    >
                      {buyingHintId === hint.id
                        ? t('challenge.hintBuying')
                        : t('challenge.hintBuy', { cost: hint.cost })}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {hintError && (
          <p className="field-error" role="alert">
            {hintError}
          </p>
        )}
      </section>

      <form onSubmit={handleSubmit} aria-labelledby="challenge-submit-heading">
        <h3 id="challenge-submit-heading" className="section-heading">
          {t('challenge.submitFlag')}
        </h3>
        <div className="submit-row">
          <input
            type="text"
            value={flag}
            onChange={(e) => setFlag(e.target.value)}
            placeholder={t('challenge.flagPlaceholder')}
            aria-label={t('challenge.submitFlag')}
            autoComplete="off"
            disabled={submitting}
          />
          <button type="submit" className="btn btn-primary" disabled={submitting || !flag.trim()}>
            {submitting ? t('challenge.submitting') : t('challenge.submit')}
          </button>
        </div>
        {result && (
          <p
            className={`submit-feedback submit-feedback-${result.kind}`}
            role="status"
            data-testid="submit-feedback"
          >
            {result.message}
          </p>
        )}
      </form>
    </Modal>
  );
}