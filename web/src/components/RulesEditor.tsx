/**
 * 커스텀 채점 규칙 에디터 + 시뮬레이터 (M4 T8, docs/04-m4-plan.md §6.2, FR-CU4).
 *
 * 규칙 카드 목록: 트리거/조건/효과 에디터 + priority 숫자 입력 + limits 접이식
 * 필드. 시뮬레이터: 트리거 선택 → 샘플 subject 자동 채움 → "실행" 시 예상
 * 이벤트/알림/억제 목록을 결과 패널에 표시 (영속화 없음 배지).
 *
 * 저장은 기존 PATCH /api/events/:slug (scoringRules 교체) — rulesClient.saveRules.
 * i18n: 모든 문자열은 t('rule.*') 키 (NFR-5 — 리소스는 i18n 소유자가 추가).
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  RuleCondition,
  RuleEffect,
  RuleSimulateResponse,
  RuleTrigger,
  ScoringRule,
} from '@flagstorm/shared';
import { api, ApiError } from '../api/client';
import { rulesApi } from '../api/rulesClient';
import { useI18n } from '../i18n';

const TRIGGERS: RuleTrigger[] = [
  'flag_submitted',
  'service_check_ok',
  'service_check_fail',
  'hill_captured',
  'hill_released',
  'phase_started',
  'time_elapsed',
  'manual',
];

const CONDITION_FIELDS = ['category', 'points', 'tag', 'team', 'timeWindow', 'count'] as const;
const EFFECT_TYPES = [
  'add_points',
  'multiply',
  'set_bonus',
  'decay_apply',
  'notify',
  'emit_trigger',
] as const;

/** 조건 초안 — value는 문자열 입력으로 받아 저장 시 타입 변환 */
interface ConditionDraft {
  field: (typeof CONDITION_FIELDS)[number];
  op: string;
  value: string;
}

/** 효과 초안 — 타입별 파라미터를 문자열 필드로 보관 */
interface EffectDraft {
  type: (typeof EFFECT_TYPES)[number];
  points: string;
  factor: string;
  applyTo: 'submission' | 'team_total';
  bonus: string;
  decay: 'none' | 'linear' | 'step';
  channel: 'feed' | 'announcement';
  message: string;
  emitTrigger: RuleTrigger;
}

interface RuleDraft {
  id: string;
  name: string;
  enabled: boolean;
  trigger: RuleTrigger;
  conditions: ConditionDraft[];
  effects: EffectDraft[];
  version: number;
  priority: string; // 빈 문자열 = 기본 0
  maxActivations: string; // 빈 문자열 = 무제한
  maxPointsPerHour: string;
}

const newCondition = (): ConditionDraft => ({
  field: 'category',
  op: 'eq',
  value: '',
});

const newEffect = (): EffectDraft => ({
  type: 'add_points',
  points: '50',
  factor: '1.5',
  applyTo: 'submission',
  bonus: '',
  decay: 'none',
  channel: 'feed',
  message: '',
  emitTrigger: 'manual',
});

const newRule = (index: number): RuleDraft => ({
  id: `rule-${index + 1}`,
  name: '',
  enabled: true,
  trigger: 'flag_submitted',
  conditions: [newCondition()],
  effects: [newEffect()],
  version: 1,
  priority: '0',
  maxActivations: '',
  maxPointsPerHour: '',
});

// ── 초안 ↔ 도메인 타입 변환 ──────────────────────────

function conditionValueToDomain(field: ConditionDraft['field'], raw: string): unknown {
  const trimmed = raw.trim();
  switch (field) {
    case 'points':
    case 'count': {
      const n = Number(trimmed);
      return Number.isNaN(n) ? 0 : n;
    }
    case 'category':
      // op 'in'은 쉼표 구분 문자열 → 배열
      return trimmed;
    case 'tag':
    case 'team':
      return trimmed;
    case 'timeWindow': {
      try {
        return JSON.parse(trimmed === '' ? '{}' : trimmed);
      } catch {
        return {};
      }
    }
  }
}

function draftConditionToDomain(draft: ConditionDraft): RuleCondition {
  const value = conditionValueToDomain(draft.field, draft.value);
  switch (draft.field) {
    case 'category':
      return draft.op === 'in' && typeof value === 'string'
        ? {
            field: 'category',
            op: 'in',
            value: value
              .split(',')
              .map((v) => v.trim())
              .filter((v) => v !== ''),
          }
        : { field: 'category', op: 'eq', value: String(value) };
    case 'points':
      return {
        field: 'points',
        op: (draft.op === 'lte' || draft.op === 'eq' ? draft.op : 'gte') as 'gte' | 'lte' | 'eq',
        value: Number(value),
      };
    case 'tag':
      return { field: 'tag', op: 'eq', value: String(value) };
    case 'team':
      return { field: 'team', op: 'eq', value: String(value) };
    case 'timeWindow':
      return {
        field: 'timeWindow',
        op: 'within',
        value: value as { startMin: number; endMin?: number },
      };
    case 'count':
      return { field: 'count', op: 'gte', value: Number(value) };
  }
}

function draftEffectToDomain(draft: EffectDraft): RuleEffect {
  const points = Number(draft.points.trim() === '' ? '0' : draft.points);
  switch (draft.type) {
    case 'add_points':
      return { type: 'add_points', points };
    case 'multiply':
      return {
        type: 'multiply',
        factor: Number(draft.factor.trim() === '' ? '1' : draft.factor),
        applyTo: draft.applyTo,
      };
    case 'set_bonus':
      return { type: 'set_bonus', bonus: draft.bonus || 'bonus', points };
    case 'decay_apply':
      return { type: 'decay_apply', decay: { type: draft.decay } };
    case 'notify':
      return { type: 'notify', channel: draft.channel, message: draft.message };
    case 'emit_trigger':
      return { type: 'emit_trigger', trigger: draft.emitTrigger };
  }
}

function draftToRule(draft: RuleDraft): ScoringRule {
  const intOrUndefined = (value: string): number | undefined => {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isNaN(parsed) ? undefined : parsed;
  };
  const priority = intOrUndefined(draft.priority) ?? 0;
  const maxActivations = intOrUndefined(draft.maxActivations);
  const maxPointsPerHour = intOrUndefined(draft.maxPointsPerHour);
  const limits =
    maxActivations !== undefined || maxPointsPerHour !== undefined
      ? {
          ...(maxActivations !== undefined ? { maxActivationsPerTrigger: maxActivations } : {}),
          ...(maxPointsPerHour !== undefined ? { maxPointsPerHour } : {}),
        }
      : undefined;
  return {
    id: draft.id.trim(),
    name: draft.name.trim() || draft.id.trim(),
    enabled: draft.enabled,
    trigger: draft.trigger,
    conditions: draft.conditions.map(draftConditionToDomain),
    effects: draft.effects.map(draftEffectToDomain),
    version: draft.version,
    priority,
    ...(limits !== undefined ? { limits } : {}),
  };
}

function ruleToDraft(rule: ScoringRule, index: number): RuleDraft {
  return {
    id: rule.id || `rule-${index + 1}`,
    name: rule.name,
    enabled: rule.enabled,
    trigger: rule.trigger,
    conditions: rule.conditions.map((c) => ({
      field: c.field as ConditionDraft['field'],
      op: c.op,
      value: Array.isArray((c as { value: unknown }).value)
        ? ((c as { value: string[] }).value).join(', ')
        : typeof (c as { value: unknown }).value === 'object'
          ? JSON.stringify((c as { value: unknown }).value)
          : String((c as { value: unknown }).value ?? ''),
    })),
    effects: rule.effects.map((e) => {
      const base = newEffect();
      switch (e.type) {
        case 'add_points':
          return { ...base, type: 'add_points' as const, points: String(e.points) };
        case 'multiply':
          return {
            ...base,
            type: 'multiply' as const,
            factor: String(e.factor),
            applyTo: e.applyTo,
          };
        case 'set_bonus':
          return { ...base, type: 'set_bonus' as const, bonus: e.bonus, points: String(e.points) };
        case 'decay_apply':
          return { ...base, type: 'decay_apply' as const, decay: e.decay.type };
        case 'notify':
          return { ...base, type: 'notify' as const, channel: e.channel, message: e.message };
        case 'emit_trigger':
          return { ...base, type: 'emit_trigger' as const, emitTrigger: e.trigger };
      }
    }),
    version: rule.version,
    priority: String(rule.priority ?? 0),
    maxActivations:
      rule.limits?.maxActivationsPerTrigger !== undefined
        ? String(rule.limits.maxActivationsPerTrigger)
        : '',
    maxPointsPerHour:
      rule.limits?.maxPointsPerHour !== undefined
        ? String(rule.limits.maxPointsPerHour)
        : '',
  };
}

/** 시뮬레이터 기본 샘플 subject (FR-CU4 — 자동 채움) */
const SAMPLE_SUBJECT = JSON.stringify(
  { category: 'web', points: 500, teamSlug: 'team-a', uniqueRef: 'sim-sample' },
  null,
  2,
);

/** 억제 사유(SuppressedRule.reason) → i18n 키 매핑 (M4 §3.5.2/§3.5.3) */
const SUPPRESSED_REASON_KEY: Record<string, string> = {
  cycle: 'rule.suppressedCycle',
  depth_limit: 'rule.suppressedDepthLimit',
  max_activations: 'rule.suppressedMaxActivations',
  max_points_per_hour: 'rule.suppressedMaxPointsPerHour',
};

export interface RulesEditorProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 규칙 에디터 + 시뮬레이터 섹션 — AdminPage에 임베드된다 (M4 §6.2) */
export function RulesEditor({ slug }: RulesEditorProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<RuleDraft[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  // 시뮬레이터 상태
  const [simTrigger, setSimTrigger] = useState<RuleTrigger>('flag_submitted');
  const [simSubject, setSimSubject] = useState(SAMPLE_SUBJECT);
  const [simulating, setSimulating] = useState(false);
  const [simResult, setSimResult] = useState<RuleSimulateResponse | null>(null);
  const [simError, setSimError] = useState<string | null>(null);

  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
  });

  // 이벤트의 현재 규칙으로 초기화 (사용자 편집 전에만)
  useEffect(() => {
    if (!dirty && eventQuery.data) {
      setDrafts(
        ((eventQuery.data.scoringRules ?? []) as ScoringRule[]).map(ruleToDraft),
      );
    }
  }, [eventQuery.data, dirty]);

  function updateRule(index: number, patch: Partial<RuleDraft>) {
    setDirty(true);
    setDrafts((prev) => prev.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  }

  function updateCondition(ruleIndex: number, condIndex: number, patch: Partial<ConditionDraft>) {
    setDirty(true);
    setDrafts((prev) =>
      prev.map((d, i) =>
        i === ruleIndex
          ? {
              ...d,
              conditions: d.conditions.map((c, j) => (j === condIndex ? { ...c, ...patch } : c)),
            }
          : d,
      ),
    );
  }

  function updateEffect(ruleIndex: number, effIndex: number, patch: Partial<EffectDraft>) {
    setDirty(true);
    setDrafts((prev) =>
      prev.map((d, i) =>
        i === ruleIndex
          ? { ...d, effects: d.effects.map((e, j) => (j === effIndex ? { ...e, ...patch } : e)) }
          : d,
      ),
    );
  }

  function addRule() {
    setDirty(true);
    setDrafts((prev) => [...prev, newRule(prev.length)]);
  }

  function removeRule(index: number) {
    setDirty(true);
    setDrafts((prev) => prev.filter((_, i) => i !== index));
  }

  function addCondition(ruleIndex: number) {
    setDirty(true);
    setDrafts((prev) =>
      prev.map((d, i) =>
        i === ruleIndex ? { ...d, conditions: [...d.conditions, newCondition()] } : d,
      ),
    );
  }

  function addEffect(ruleIndex: number) {
    setDirty(true);
    setDrafts((prev) =>
      prev.map((d, i) =>
        i === ruleIndex ? { ...d, effects: [...d.effects, newEffect()] } : d,
      ),
    );
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setMessage(null);
    try {
      await rulesApi.saveRules(
        slug,
        drafts.map(draftToRule),
      );
      setMessage({ kind: 'ok', text: t('rule.saved') });
      setDirty(false);
      void queryClient.invalidateQueries({ queryKey: ['event', slug] });
    } catch (err) {
      setMessage({
        kind: 'error',
        text: err instanceof ApiError && err.message ? err.message : t('rule.saveError'),
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleSimulate(event: FormEvent) {
    event.preventDefault();
    if (simulating) return;
    setSimulating(true);
    setSimError(null);
    setSimResult(null);
    try {
      let subject: Record<string, unknown>;
      try {
        subject = JSON.parse(simSubject === '' ? '{}' : simSubject);
      } catch {
        setSimError(t('rule.simulateSubjectInvalid'));
        return;
      }
      const result = await rulesApi.simulateRules(slug, {
        rules: drafts.map(draftToRule),
        trigger: simTrigger,
        subject,
      });
      setSimResult(result);
    } catch (err) {
      setSimError(
        err instanceof ApiError && err.message ? err.message : t('rule.simulateError'),
      );
    } finally {
      setSimulating(false);
    }
  }

  if (eventQuery.isError) {
    return (
      <section className="card" aria-labelledby="rules-editor-heading">
        <h2 id="rules-editor-heading" className="section-heading" style={{ marginTop: 0 }}>
          {t('rule.heading')}
        </h2>
        <p className="form-error">{t('rule.loadError')}</p>
      </section>
    );
  }

  return (
    <section className="card" aria-labelledby="rules-editor-heading">
      <h2 id="rules-editor-heading" className="section-heading" style={{ marginTop: 0 }}>
        {t('rule.heading')}
      </h2>

      {eventQuery.isPending && <p>{t('common.loading')}</p>}

      {drafts.length === 0 && !eventQuery.isPending && (
        <p className="page-subheading">{t('rule.noRules')}</p>
      )}

      <form onSubmit={handleSave}>
        {drafts.map((draft, index) => (
          <fieldset
            key={index}
            className="field"
            style={{ marginBottom: '0.75rem' }}
            aria-label={t('rule.rowLabel', { index: index + 1 })}
          >
            <legend style={{ fontWeight: 600 }}>
              {t('rule.rowLabel', { index: index + 1 })}
            </legend>
            <div style={{ display: 'grid', gap: '0.4rem' }}>
              <label>
                {t('rule.ruleId')}
                <input
                  type="text"
                  value={draft.id}
                  onChange={(e) => updateRule(index, { id: e.target.value })}
                  required
                />
              </label>
              <label>
                {t('rule.ruleName')}
                <input
                  type="text"
                  value={draft.name}
                  onChange={(e) => updateRule(index, { name: e.target.value })}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(e) => updateRule(index, { enabled: e.target.checked })}
                />{' '}
                {t('rule.enabled')}
              </label>
              <label>
                {t('rule.trigger')}
                <select
                  value={draft.trigger}
                  onChange={(e) =>
                    updateRule(index, { trigger: e.target.value as RuleTrigger })
                  }
                >
                  {TRIGGERS.map((trigger) => (
                    <option key={trigger} value={trigger}>
                      {t(`rule.trigger${trigger.charAt(0).toUpperCase()}${trigger.slice(1)}`)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t('rule.priority')}
                <input
                  type="number"
                  min={0}
                  max={1000}
                  value={draft.priority}
                  onChange={(e) => updateRule(index, { priority: e.target.value })}
                />
              </label>

              {/* 조건 에디터 (AND 조합) */}
              <div role="group" aria-label={t('rule.conditions')}>
                <strong>{t('rule.conditions')}</strong>
                {draft.conditions.map((cond, ci) => (
                  <div key={ci} style={{ display: 'flex', gap: '0.3rem', marginTop: '0.25rem' }}>
                    <select
                      value={cond.field}
                      aria-label={t('rule.conditionField', { index: ci + 1 })}
                      onChange={(e) =>
                        updateCondition(index, ci, {
                          field: e.target.value as ConditionDraft['field'],
                        })
                      }
                    >
                      {CONDITION_FIELDS.map((field) => (
                        <option key={field} value={field}>
                          {t(`rule.conditionField${field.charAt(0).toUpperCase()}${field.slice(1)}`)}
                        </option>
                      ))}
                    </select>
                    <select
                      value={cond.op}
                      aria-label={t('rule.conditionOp', { index: ci + 1 })}
                      onChange={(e) => updateCondition(index, ci, { op: e.target.value })}
                    >
                      <option value="eq">eq</option>
                      <option value="in">in</option>
                      <option value="gte">gte</option>
                      <option value="lte">lte</option>
                      <option value="within">within</option>
                    </select>
                    <input
                      type="text"
                      value={cond.value}
                      aria-label={t('rule.conditionValue', { index: ci + 1 })}
                      onChange={(e) => updateCondition(index, ci, { value: e.target.value })}
                      placeholder={t('rule.conditionValuePlaceholder')}
                    />
                  </div>
                ))}
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => addCondition(index)}
                >
                  {t('rule.addCondition')}
                </button>
              </div>

              {/* 효과 에디터 */}
              <div role="group" aria-label={t('rule.effects')}>
                <strong>{t('rule.effects')}</strong>
                {draft.effects.map((effect, ei) => (
                  <div key={ei} style={{ display: 'grid', gap: '0.25rem', marginTop: '0.25rem' }}>
                    <select
                      value={effect.type}
                      aria-label={t('rule.effectType', { index: ei + 1 })}
                      onChange={(e) =>
                        updateEffect(index, ei, { type: e.target.value as EffectDraft['type'] })
                      }
                    >
                      {EFFECT_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {t(`rule.effect${type.charAt(0).toUpperCase()}${type.slice(1)}`)}
                        </option>
                      ))}
                    </select>
                    {effect.type === 'add_points' && (
                      <input
                        type="number"
                        value={effect.points}
                        aria-label={t('rule.effectPoints')}
                        onChange={(e) => updateEffect(index, ei, { points: e.target.value })}
                      />
                    )}
                    {effect.type === 'multiply' && (
                      <div style={{ display: 'flex', gap: '0.3rem' }}>
                        <input
                          type="number"
                          step="0.1"
                          value={effect.factor}
                          aria-label={t('rule.effectFactor')}
                          onChange={(e) => updateEffect(index, ei, { factor: e.target.value })}
                        />
                        <select
                          value={effect.applyTo}
                          aria-label={t('rule.effectApplyTo')}
                          onChange={(e) =>
                            updateEffect(index, ei, {
                              applyTo: e.target.value as EffectDraft['applyTo'],
                            })
                          }
                        >
                          <option value="submission">submission</option>
                          <option value="team_total">team_total</option>
                        </select>
                      </div>
                    )}
                    {effect.type === 'set_bonus' && (
                      <div style={{ display: 'flex', gap: '0.3rem' }}>
                        <input
                          type="text"
                          value={effect.bonus}
                          aria-label={t('rule.effectBonusName')}
                          onChange={(e) => updateEffect(index, ei, { bonus: e.target.value })}
                        />
                        <input
                          type="number"
                          value={effect.points}
                          aria-label={t('rule.effectPoints')}
                          onChange={(e) => updateEffect(index, ei, { points: e.target.value })}
                        />
                      </div>
                    )}
                    {effect.type === 'decay_apply' && (
                      <select
                        value={effect.decay}
                        aria-label={t('rule.effectDecayType')}
                        onChange={(e) =>
                          updateEffect(index, ei, { decay: e.target.value as EffectDraft['decay'] })
                        }
                      >
                        <option value="none">none</option>
                        <option value="linear">linear</option>
                        <option value="step">step</option>
                      </select>
                    )}
                    {effect.type === 'notify' && (
                      <div style={{ display: 'flex', gap: '0.3rem' }}>
                        <select
                          value={effect.channel}
                          aria-label={t('rule.effectChannel')}
                          onChange={(e) =>
                            updateEffect(index, ei, {
                              channel: e.target.value as EffectDraft['channel'],
                            })
                          }
                        >
                          <option value="feed">feed</option>
                          <option value="announcement">announcement</option>
                        </select>
                        <input
                          type="text"
                          value={effect.message}
                          aria-label={t('rule.effectMessage')}
                          onChange={(e) => updateEffect(index, ei, { message: e.target.value })}
                        />
                      </div>
                    )}
                    {effect.type === 'emit_trigger' && (
                      <select
                        value={effect.emitTrigger}
                        aria-label={t('rule.effectEmitTrigger')}
                        onChange={(e) =>
                          updateEffect(index, ei, {
                            emitTrigger: e.target.value as RuleTrigger,
                          })
                        }
                      >
                        {TRIGGERS.map((trigger) => (
                          <option key={trigger} value={trigger}>
                            {t(
                              `rule.trigger${trigger.charAt(0).toUpperCase()}${trigger.slice(1)}`,
                            )}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                ))}
                <button type="button" className="btn btn-small" onClick={() => addEffect(index)}>
                  {t('rule.addEffect')}
                </button>
              </div>

              {/* limits 접이식 필드 (FR-CU6) */}
              <details>
                <summary>{t('rule.limits')}</summary>
                <label>
                  {t('rule.maxActivations')}
                  <input
                    type="number"
                    min={1}
                    value={draft.maxActivations}
                    onChange={(e) => updateRule(index, { maxActivations: e.target.value })}
                    placeholder={t('rule.unlimited')}
                  />
                </label>
                <label>
                  {t('rule.maxPointsPerHour')}
                  <input
                    type="number"
                    min={0}
                    value={draft.maxPointsPerHour}
                    onChange={(e) => updateRule(index, { maxPointsPerHour: e.target.value })}
                    placeholder={t('rule.unlimited')}
                  />
                </label>
              </details>

              <button
                type="button"
                className="btn btn-small"
                onClick={() => removeRule(index)}
                aria-label={t('rule.remove', { index: index + 1 })}
              >
                {t('rule.removeShort')}
              </button>
            </div>
          </fieldset>
        ))}

        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem' }}>
          <button type="button" className="btn btn-small" onClick={addRule}>
            {t('rule.add')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? t('rule.saving') : t('common.save')}
          </button>
        </div>
      </form>

      {/* 시뮬레이터 (FR-CU4) — 영속화 없음 */}
      <form
        onSubmit={handleSimulate}
        aria-labelledby="rules-simulator-heading"
        style={{ marginTop: '1rem', borderTop: '1px solid var(--border, #ccc)', paddingTop: '0.75rem' }}
      >
        <h3 id="rules-simulator-heading" style={{ marginTop: 0 }}>
          {t('rule.simulateTitle')}
          <span className="hint-cost" style={{ marginLeft: '0.5rem' }}>
            {t('rule.noPersistence')}
          </span>
        </h3>
        <label>
          {t('rule.simulateTrigger')}
          <select
            value={simTrigger}
            onChange={(e) => setSimTrigger(e.target.value as RuleTrigger)}
          >
            {TRIGGERS.map((trigger) => (
              <option key={trigger} value={trigger}>
                {t(`rule.trigger${trigger.charAt(0).toUpperCase()}${trigger.slice(1)}`)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('rule.simulateSubject')}
          <textarea
            value={simSubject}
            onChange={(e) => setSimSubject(e.target.value)}
            rows={5}
            aria-label={t('rule.simulateSubject')}
          />
        </label>
        <button type="submit" className="btn btn-small" disabled={simulating}>
          {simulating ? t('rule.simulating') : t('rule.simulateRun')}
        </button>

        {simError && (
          <p className="form-error" role="alert">
            {simError}
          </p>
        )}

        {simResult && (
          <div aria-live="polite" style={{ marginTop: '0.5rem' }}>
            <p style={{ margin: '0.25rem 0' }}>
              <strong>{t('rule.simEvents')}</strong> ({simResult.events.length})
            </p>
            <ul className="hint-list">
              {simResult.events.map((simEvent, i) => (
                <li key={i} className="hint-item">
                  <code>
                    {simEvent.type} +{simEvent.pointsDelta}
                  </code>{' '}
                  <span className="hint-cost">{simEvent.idempotencyKey}</span>
                </li>
              ))}
            </ul>
            {simResult.notifications.length > 0 && (
              <>
                <p style={{ margin: '0.25rem 0' }}>
                  <strong>{t('rule.simNotifications')}</strong> ({simResult.notifications.length})
                </p>
                <ul className="hint-list">
                  {simResult.notifications.map((n, i) => (
                    <li key={i} className="hint-item">
                      [{n.channel}] {n.message}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {simResult.suppressed.length > 0 && (
              <>
                <p style={{ margin: '0.25rem 0' }}>
                  <strong>{t('rule.simSuppressed')}</strong> ({simResult.suppressed.length})
                </p>
                <ul className="hint-list">
                  {simResult.suppressed.map((s, i) => (
                    <li key={i} className="hint-item">
                      <code>{s.ruleId}</code> —{' '}
                      {t(SUPPRESSED_REASON_KEY[s.reason] ?? `rule.suppressed${s.reason}`)}
                      {s.detail ? ` (${s.detail})` : ''}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {simResult.events.length === 0 &&
              simResult.notifications.length === 0 &&
              simResult.suppressed.length === 0 && (
                <p className="page-subheading">{t('rule.simEmpty')}</p>
              )}
          </div>
        )}
      </form>

      {message && (
        <p
          className={message.kind === 'ok' ? 'message-ok' : 'message-error'}
          role={message.kind === 'ok' ? 'status' : 'alert'}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}

export default RulesEditor;