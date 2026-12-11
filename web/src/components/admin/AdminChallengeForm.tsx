/**
 * 관리자용 문제 생성/수정 폼 — 플래그 검증 방식, 힌트 에디터, 감쇠 설정 포함.
 *
 * 신규/수정을 동일 폼으로 처리한다 (initial 이 없으면 생성). 저장 성공 시
 * onSaved() 콜백 (부모가 다이얼로그 닫기 + 캐시 무효화 + 토스트), 오류는
 * 인라인(aria alert)으로 표시하고 폼을 유지한다.
 */
import { useState, type FormEvent } from 'react';
import { Plus, X } from 'lucide-react';
import type {
  Challenge,
  ChallengeConfig,
  ChallengeStatus,
  DecayType,
  FlagType,
} from '@flagstorm/shared';
import { api, ApiError, newIdempotencyKey } from '../../api/client';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input, Label, Textarea } from '../ui/field';
import { fieldClass, selectClass } from './adminClasses';

export interface AdminChallengeFormProps {
  /** 이벤트 슬러그 */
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

export function AdminChallengeForm({ eventSlug, initial, onSaved, onCancel }: AdminChallengeFormProps) {
  const { t } = useI18n();
  const isEdit = initial != null;

  const [title, setTitle] = useState(initial?.title ?? '');
  const [slug, setSlug] = useState(initial?.slug ?? '');
  const [category, setCategory] = useState(initial?.category ?? 'misc');
  const [points, setPoints] = useState(initial?.points ?? 100);
  // 서버 기본값은 'draft' — UI에서는 기본 공개(published)로 두어 생성 즉시
  // 참가자에게 보이게 한다 (기존 ChallengeForm과 동일한 결정).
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
    <form
      onSubmit={handleSubmit}
      className="mt-4 flex flex-col gap-4"
      aria-label={isEdit ? t('admin.editChallenge') : t('admin.newChallenge')}
    >
      {/* 기본 정보 — 2단 그리드 (모바일 1단) */}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className={fieldClass}>
          <Label htmlFor="challenge-title">{t('admin.challengeTitle')}</Label>
          <Input
            id="challenge-title"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
          />
        </div>
        <div className={fieldClass}>
          <Label htmlFor="challenge-slug">{t('admin.challengeSlug')}</Label>
          <Input
            id="challenge-slug"
            type="text"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            required
          />
        </div>
        <div className={fieldClass}>
          <Label htmlFor="challenge-category">{t('admin.challengeCategory')}</Label>
          <Input
            id="challenge-category"
            type="text"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            required
          />
        </div>
        <div className={fieldClass}>
          <Label htmlFor="challenge-points">{t('admin.challengePoints')}</Label>
          <Input
            id="challenge-points"
            type="number"
            min={0}
            step={50}
            value={points}
            onChange={(e) => setPoints(Number(e.target.value))}
            required
          />
        </div>
        <div className={fieldClass}>
          <Label htmlFor="challenge-status">{t('admin.challengeStatus')}</Label>
          <select
            id="challenge-status"
            className={selectClass}
            value={status}
            onChange={(e) => setStatus(e.target.value as ChallengeStatus)}
          >
            <option value="draft">{t('admin.challengeStatusDraft')}</option>
            <option value="published">{t('admin.challengeStatusPublished')}</option>
            <option value="hidden">{t('admin.challengeStatusHidden')}</option>
            <option value="archived">{t('admin.challengeStatusArchived')}</option>
          </select>
        </div>
        <div className={fieldClass}>
          <Label htmlFor="challenge-flag-type">{t('admin.flagType')}</Label>
          <select
            id="challenge-flag-type"
            className={selectClass}
            value={flagType}
            onChange={(e) => setFlagType(e.target.value as FlagType)}
          >
            <option value="static">{t('admin.flagTypeStatic')}</option>
            <option value="regex">{t('admin.flagTypeRegex')}</option>
            <option value="dynamic_hmac">{t('admin.flagTypeDynamicHmac')}</option>
          </select>
        </div>
      </div>

      <div className={fieldClass}>
        <Label htmlFor="challenge-description">{t('home.eventDescription')}</Label>
        <Textarea
          id="challenge-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
        />
      </div>

      {/* 플래그 값 — 타입별 조건부 필드 */}
      {flagType === 'static' && (
        <div className={fieldClass}>
          <Label htmlFor="challenge-flag-value">{t('admin.flagValue')}</Label>
          <Input
            id="challenge-flag-value"
            type="text"
            value={flagValue}
            onChange={(e) => setFlagValue(e.target.value)}
          />
        </div>
      )}
      {flagType === 'regex' && (
        <div className={fieldClass}>
          <Label htmlFor="challenge-flag-pattern">{t('admin.flagPattern')}</Label>
          <Input
            id="challenge-flag-pattern"
            type="text"
            value={flagPattern}
            onChange={(e) => setFlagPattern(e.target.value)}
            maxLength={200}
          />
        </div>
      )}
      {flagType === 'dynamic_hmac' && (
        <div className={fieldClass}>
          <Label htmlFor="challenge-flag-secret">{t('admin.flagDynamicSecretRef')}</Label>
          <Input
            id="challenge-flag-secret"
            type="text"
            value={dynamicSecretRef}
            onChange={(e) => setDynamicSecretRef(e.target.value)}
          />
        </div>
      )}

      {/* 힌트 에디터 */}
      <fieldset className="flex flex-col gap-2 border-0 p-0 m-0">
        <legend className="mb-1 text-sm font-medium text-fg">{t('admin.hints')}</legend>
        {hints.map((hint, index) => (
          <div key={hint.id} className="flex items-center gap-2">
            <Input
              type="text"
              value={hint.text}
              onChange={(e) => updateHint(index, { text: e.target.value })}
              aria-label={`${t('admin.hintText')} ${index + 1}`}
              className="flex-1"
            />
            <Input
              type="number"
              min={0}
              value={hint.cost}
              onChange={(e) => updateHint(index, { cost: Number(e.target.value) })}
              aria-label={`${t('admin.hintCost')} ${index + 1}`}
              className="w-24"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => removeHint(index)}
              aria-label={`${t('admin.removeHint')} ${index + 1}`}
            >
              <X className="h-4 w-4" aria-hidden />
            </Button>
          </div>
        ))}
        <div>
          <Button type="button" variant="outline" size="sm" onClick={addHint}>
            <Plus className="h-3.5 w-3.5" aria-hidden />
            {t('admin.addHint')}
          </Button>
        </div>
      </fieldset>

      {/* 점수 감쇠 */}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className={fieldClass}>
          <Label htmlFor="challenge-decay">{t('admin.decay')}</Label>
          <select
            id="challenge-decay"
            className={selectClass}
            value={decayType}
            onChange={(e) => setDecayType(e.target.value as DecayType)}
          >
            <option value="none">{t('admin.decayNone')}</option>
            <option value="linear">{t('admin.decayLinear')}</option>
            <option value="step">{t('admin.decayStep')}</option>
          </select>
        </div>
        {decayType === 'linear' && (
          <div className={fieldClass}>
            <Label htmlFor="challenge-decay-per-hour">{t('admin.decayPointsPerHour')}</Label>
            <Input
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
            <div className={fieldClass}>
              <Label htmlFor="challenge-decay-step-points">{t('admin.decayStepPoints')}</Label>
              <Input
                id="challenge-decay-step-points"
                type="number"
                min={0}
                value={decayStepPoints}
                onChange={(e) => setDecayStepPoints(Number(e.target.value))}
              />
            </div>
            <div className={fieldClass}>
              <Label htmlFor="challenge-decay-interval">{t('admin.decayIntervalMin')}</Label>
              <Input
                id="challenge-decay-interval"
                type="number"
                min={1}
                value={decayIntervalMin}
                onChange={(e) => setDecayIntervalMin(Number(e.target.value))}
              />
            </div>
          </>
        )}
      </div>

      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}

      <div className="flex items-center gap-3">
        <Button type="submit" disabled={submitting}>
          {isEdit ? t('admin.updateChallenge') : t('admin.createChallenge')}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        )}
      </div>
    </form>
  );
}

export default AdminChallengeForm;