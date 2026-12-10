import { useState, type FormEvent } from 'react';
import type {
  Challenge,
  ChallengeConfig,
  ChallengeStatus,
  DecayType,
  FlagType,
} from '@flagstorm/shared';
import { api, ApiError, newIdempotencyKey } from '../api/client';
import { useI18n } from '../i18n';

export interface ChallengeFormProps {
  eventSlug: string;
  /** 수정 대상 — 없으면 신규 생성 */
  initial?: Challenge | null;
  onSaved: () => void;
  onCancel?: () => void;
}

interface HintDraft {
  id: string;
  text: string;
  cost: number;
}

/** 관리자용 문제 생성/수정 폼 — 플래그 검증 방식, 힌트 에디터, 감쇠 설정 포함 */
export function ChallengeForm({ eventSlug, initial, onSaved, onCancel }: ChallengeFormProps) {
  const { t } = useI18n();
  const isEdit = initial != null;

  const [title, setTitle] = useState(initial?.title ?? '');
  const [slug, setSlug] = useState(initial?.slug ?? '');
  const [category, setCategory] = useState(initial?.category ?? 'misc');
  const [points, setPoints] = useState(initial?.points ?? 100);
  // 서버 기본값은 'draft' — 비-작성자에게는 'published' 문제만 노출되므로
  // UI에서는 기본 공개(published)로 두어 생성 즉시 참가자에게 보이게 한다.
  const [status, setStatus] = useState<ChallengeStatus>(initial?.status ?? 'published');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [flagType, setFlagType] = useState<FlagType>(initial?.config?.flag?.type ?? 'static');
  const [flagValue, setFlagValue] = useState(initial?.config?.flag?.value ?? '');
  const [flagPattern, setFlagPattern] = useState(initial?.config?.flag?.pattern ?? '');
  const [dynamicSecretRef, setDynamicSecretRef] = useState(
    initial?.config?.flag?.dynamicSecretRef ?? '',
  );
  const [hints, setHints] = useState<HintDraft[]>(
    (initial?.config?.hints ?? []).map((h) => ({ id: h.id, text: h.text, cost: h.cost })),
  );
  const [decayType, setDecayType] = useState<DecayType>(initial?.config?.decay?.type ?? 'none');
  const [decayPointsPerHour, setDecayPointsPerHour] = useState(
    initial?.config?.decay?.params?.pointsPerHour ?? 10,
  );
  const [decayStepPoints, setDecayStepPoints] = useState(
    initial?.config?.decay?.params?.stepPoints ?? 10,
  );
  const [decayIntervalMin, setDecayIntervalMin] = useState(
    initial?.config?.decay?.params?.intervalMin ?? 30,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function addHint() {
    setHints((prev) => [...prev, { id: newIdempotencyKey(), text: '', cost: 10 }]);
  }

  function updateHint(index: number, patch: Partial<HintDraft>) {
    setHints((prev) => prev.map((hint, i) => (i === index ? { ...hint, ...patch } : hint)));
  }

  function removeHint(index: number) {
    setHints((prev) => prev.filter((_, i) => i !== index));
  }

  function buildConfig(): Partial<ChallengeConfig> {
    const flag =
      flagType === 'static'
        ? { type: 'static' as const, value: flagValue }
        : flagType === 'regex'
          ? { type: 'regex' as const, pattern: flagPattern }
          : { type: 'dynamic_hmac' as const, dynamicSecretRef: dynamicSecretRef };

    const decay =
      decayType === 'linear'
        ? { type: 'linear' as const, params: { pointsPerHour: decayPointsPerHour } }
        : decayType === 'step'
          ? {
              type: 'step' as const,
              params: { stepPoints: decayStepPoints, intervalMin: decayIntervalMin },
            }
          : { type: 'none' as const };

    return {
      flag,
      hints: hints
        .filter((hint) => hint.text.trim() !== '')
        .map((hint) => ({ id: hint.id, text: hint.text, cost: hint.cost })),
      decay,
    };
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting || !title.trim() || !slug.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      if (isEdit && initial) {
        await api.updateChallenge(eventSlug, initial.id, {
          title: title.trim(),
          slug: slug.trim(),
          category: category.trim(),
          points,
          status,
          description,
          config: buildConfig(),
        });
      } else {
        await api.createChallenge(eventSlug, {
          slug: slug.trim(),
          title: title.trim(),
          description,
          category: category.trim(),
          points,
          status,
          config: buildConfig(),
        });
      }
      onSaved();
    } catch (err) {
      setError(
        err instanceof ApiError && err.message ? err.message : t('admin.saveError'),
      );
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="card" aria-label={isEdit ? t('admin.editChallenge') : t('admin.newChallenge')}>
      <h3 className="section-heading" style={{ marginTop: 0 }}>
        {isEdit ? t('admin.editChallenge') : t('admin.newChallenge')}
      </h3>

      <div className="field">
        <label htmlFor="challenge-title">{t('admin.challengeTitle')}</label>
        <input
          id="challenge-title"
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          required
        />
      </div>

      <div className="field">
        <label htmlFor="challenge-slug">{t('admin.challengeSlug')}</label>
        <input
          id="challenge-slug"
          type="text"
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
          pattern="[a-z0-9]+(-[a-z0-9]+)*"
          required
        />
      </div>

      <div className="field">
        <label htmlFor="challenge-category">{t('admin.challengeCategory')}</label>
        <input
          id="challenge-category"
          type="text"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          required
        />
      </div>

      <div className="field">
        <label htmlFor="challenge-points">{t('admin.challengePoints')}</label>
        <input
          id="challenge-points"
          type="number"
          min={0}
          step={50}
          value={points}
          onChange={(e) => setPoints(Number(e.target.value))}
          required
        />
      </div>

      <div className="field">
        <label htmlFor="challenge-status">{t('admin.challengeStatus')}</label>
        <select
          id="challenge-status"
          value={status}
          onChange={(e) => setStatus(e.target.value as ChallengeStatus)}
        >
          <option value="draft">{t('admin.challengeStatusDraft')}</option>
          <option value="published">{t('admin.challengeStatusPublished')}</option>
          <option value="hidden">{t('admin.challengeStatusHidden')}</option>
          <option value="archived">{t('admin.challengeStatusArchived')}</option>
        </select>
      </div>

      <div className="field">
        <label htmlFor="challenge-description">{t('home.eventDescription')}</label>
        <textarea
          id="challenge-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>

      <div className="field">
        <label htmlFor="challenge-flag-type">{t('admin.flagType')}</label>
        <select
          id="challenge-flag-type"
          value={flagType}
          onChange={(e) => setFlagType(e.target.value as FlagType)}
        >
          <option value="static">{t('admin.flagTypeStatic')}</option>
          <option value="regex">{t('admin.flagTypeRegex')}</option>
          <option value="dynamic_hmac">{t('admin.flagTypeDynamicHmac')}</option>
        </select>
      </div>

      {flagType === 'static' && (
        <div className="field">
          <label htmlFor="challenge-flag-value">{t('admin.flagValue')}</label>
          <input
            id="challenge-flag-value"
            type="text"
            value={flagValue}
            onChange={(e) => setFlagValue(e.target.value)}
          />
        </div>
      )}
      {flagType === 'regex' && (
        <div className="field">
          <label htmlFor="challenge-flag-pattern">{t('admin.flagPattern')}</label>
          <input
            id="challenge-flag-pattern"
            type="text"
            value={flagPattern}
            onChange={(e) => setFlagPattern(e.target.value)}
            maxLength={200}
          />
        </div>
      )}
      {flagType === 'dynamic_hmac' && (
        <div className="field">
          <label htmlFor="challenge-flag-secret">{t('admin.flagDynamicSecretRef')}</label>
          <input
            id="challenge-flag-secret"
            type="text"
            value={dynamicSecretRef}
            onChange={(e) => setDynamicSecretRef(e.target.value)}
          />
        </div>
      )}

      <fieldset className="field" style={{ border: 'none', padding: 0, margin: '0 0 0.9rem' }}>
        <legend style={{ fontWeight: 600, fontSize: '0.85rem', color: 'var(--text-muted)', marginBottom: '0.3rem' }}>
          {t('admin.hints')}
        </legend>
        {hints.map((hint, index) => (
          <div key={hint.id} className="hint-editor-row">
            <input
              type="text"
              value={hint.text}
              onChange={(e) => updateHint(index, { text: e.target.value })}
              aria-label={`${t('admin.hintText')} ${index + 1}`}
            />
            <input
              type="number"
              min={0}
              value={hint.cost}
              onChange={(e) => updateHint(index, { cost: Number(e.target.value) })}
              aria-label={`${t('admin.hintCost')} ${index + 1}`}
            />
            <button
              type="button"
              className="btn btn-small"
              onClick={() => removeHint(index)}
              aria-label={`${t('admin.removeHint')} ${index + 1}`}
            >
              ✕
            </button>
          </div>
        ))}
        <button type="button" className="btn btn-small" onClick={addHint}>
          + {t('admin.addHint')}
        </button>
      </fieldset>

      <div className="field">
        <label htmlFor="challenge-decay">{t('admin.decay')}</label>
        <select
          id="challenge-decay"
          value={decayType}
          onChange={(e) => setDecayType(e.target.value as DecayType)}
        >
          <option value="none">{t('admin.decayNone')}</option>
          <option value="linear">{t('admin.decayLinear')}</option>
          <option value="step">{t('admin.decayStep')}</option>
        </select>
      </div>
      {decayType === 'linear' && (
        <div className="field">
          <label htmlFor="challenge-decay-per-hour">{t('admin.decayPointsPerHour')}</label>
          <input
            id="challenge-decay-per-hour"
            type="number"
            min={0}
            value={decayPointsPerHour}
            onChange={(e) => setDecayPointsPerHour(Number(e.target.value))}
          />
        </div>
      )}
      {decayType === 'step' && (
        <>
          <div className="field">
            <label htmlFor="challenge-decay-step-points">{t('admin.decayStepPoints')}</label>
            <input
              id="challenge-decay-step-points"
              type="number"
              min={0}
              value={decayStepPoints}
              onChange={(e) => setDecayStepPoints(Number(e.target.value))}
            />
          </div>
          <div className="field">
            <label htmlFor="challenge-decay-interval">{t('admin.decayIntervalMin')}</label>
            <input
              id="challenge-decay-interval"
              type="number"
              min={1}
              value={decayIntervalMin}
              onChange={(e) => setDecayIntervalMin(Number(e.target.value))}
            />
          </div>
        </>
      )}

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}

      <div style={{ display: 'flex', gap: '0.5rem' }}>
        <button type="submit" className="btn btn-primary" disabled={submitting}>
          {isEdit ? t('admin.updateChallenge') : t('admin.createChallenge')}
        </button>
        {onCancel && (
          <button type="button" className="btn" onClick={onCancel}>
            {t('common.cancel')}
          </button>
        )}
      </div>
    </form>
  );
}