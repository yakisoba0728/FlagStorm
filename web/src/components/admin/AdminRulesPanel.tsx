/**
 * 커스텀 채점 규칙 에디터 + 시뮬레이터 (M4 T8, FR-CU4) — 시스템 탭에 임베드된다.
 *
 * 규칙 카드 목록: 트리거/조건/효과 에디터 + priority 숫자 입력 + limits
 * 필드. 시뮬레이터: 트리거 선택 → 샘플 subject 자동 채움 → "실행" 시 예상
 * 이벤트/알림/억제 목록을 결과 패널에 표시 (영속화 없음 배지).
 *
 * 저장은 기존 PATCH /api/events/:slug (scoringRules 교체) — rulesApi.saveRules.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, Trash2, X } from 'lucide-react';
import type {
  RuleCondition,
  RuleEffect,
  RuleSimulateResponse,
  RuleTrigger,
  ScoringRule,
} from '@flagstorm/shared';
import { api, ApiError } from '../../api/client';
import { rulesApi } from '../../api/rulesClient';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { ErrorState, Separator, Skeleton } from '../ui/feedback';
import { Input, Label, Textarea } from '../ui/field';
import { Switch } from '../ui/switch';
import { fieldClass, selectClass } from './adminClasses';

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

function triggerKey(trigger: RuleTrigger): string {
  return `rule.trigger${trigger.charAt(0).toUpperCase()}${trigger.slice(1)}`;
}

function effectTypeKey(type: string): string {
  return `rule.effect${type.charAt(0).toUpperCase()}${type.slice(1)}`;
}

function conditionFieldKey(field: string): string {
  return `rule.conditionField${field.charAt(0).toUpperCase()}${field.slice(1)}`;
}

export interface AdminRulesPanelProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 규칙 에디터 + 시뮬레이터 패널 — 시스템 탭에 임베드된다 (M4 §6.2) */
export function AdminRulesPanel({ slug }: AdminRulesPanelProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<RuleDraft[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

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

  function removeCondition(ruleIndex: number, condIndex: number) {
    setDirty(true);
    setDrafts((prev) =>
      prev.map((d, i) =>
        i === ruleIndex
          ? { ...d, conditions: d.conditions.filter((_, j) => j !== condIndex) }
          : d,
      ),
    );
  }

  function removeEffect(ruleIndex: number, effIndex: number) {
    setDirty(true);
    setDrafts((prev) =>
      prev.map((d, i) =>
        i === ruleIndex
          ? { ...d, effects: d.effects.filter((_, j) => j !== effIndex) }
          : d,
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
    try {
      await rulesApi.saveRules(
        slug,
        drafts.map(draftToRule),
      );
      toast.success(t('rule.saved'));
      setDirty(false);
      void queryClient.invalidateQueries({ queryKey: ['event', slug] });
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('rule.saveError'),
      );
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

  return (
    <Card aria-labelledby="rules-editor-heading">
      <CardHeader className="flex-row items-center justify-between gap-3">
        <CardTitle id="rules-editor-heading">{t('rule.heading')}</CardTitle>
        {drafts.length > 0 && (
          <Button type="button" variant="outline" size="sm" onClick={addRule}>
            <Plus className="h-3.5 w-3.5" aria-hidden />
            {t('rule.add')}
          </Button>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {eventQuery.isError && (
          <ErrorState
            message={t('rule.loadError')}
            onRetry={() => void eventQuery.refetch()}
          />
        )}

        {eventQuery.isPending && (
          <div className="flex flex-col gap-2" aria-busy="true">
            {Array.from({ length: 2 }).map((_, i) => (
              <Skeleton key={i} className="h-24 w-full" />
            ))}
          </div>
        )}

        {drafts.length === 0 && !eventQuery.isPending && (
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm text-muted">{t('rule.noRules')}</p>
            <Button type="button" variant="outline" size="sm" onClick={addRule}>
              <Plus className="h-3.5 w-3.5" aria-hidden />
              {t('rule.add')}
            </Button>
          </div>
        )}

        <form onSubmit={handleSave} className="flex flex-col gap-4">
          {drafts.map((draft, index) => (
            <fieldset
              key={index}
              className="m-0 rounded-lg border border-line bg-surface-2/40 p-4"
              aria-label={t('rule.rowLabel', { index: index + 1 })}
            >
              <legend className="flex items-center gap-2 px-1 text-sm font-semibold text-fg">
                {t('rule.rowLabel', { index: index + 1 })}
                <label className="ml-2 flex items-center gap-2 text-xs font-normal text-muted">
                  <Switch
                    id={`rule-${index}-enabled`}
                    checked={draft.enabled}
                    onCheckedChange={(checked) => updateRule(index, { enabled: checked })}
                  />
                  {t('rule.enabled')}
                </label>
              </legend>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className={fieldClass}>
                  <Label htmlFor={`rule-${index}-id`}>{t('rule.ruleId')}</Label>
                  <Input
                    id={`rule-${index}-id`}
                    type="text"
                    value={draft.id}
                    onChange={(e) => updateRule(index, { id: e.target.value })}
                    required
                  />
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`rule-${index}-name`}>{t('rule.ruleName')}</Label>
                  <Input
                    id={`rule-${index}-name`}
                    type="text"
                    value={draft.name}
                    onChange={(e) => updateRule(index, { name: e.target.value })}
                  />
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`rule-${index}-trigger`}>{t('rule.trigger')}</Label>
                  <select
                    id={`rule-${index}-trigger`}
                    className={selectClass}
                    value={draft.trigger}
                    onChange={(e) =>
                      updateRule(index, { trigger: e.target.value as RuleTrigger })
                    }
                  >
                    {TRIGGERS.map((trigger) => (
                      <option key={trigger} value={trigger}>
                        {t(triggerKey(trigger))}
                      </option>
                    ))}
                  </select>
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`rule-${index}-priority`}>{t('rule.priority')}</Label>
                  <Input
                    id={`rule-${index}-priority`}
                    type="number"
                    min={0}
                    max={1000}
                    value={draft.priority}
                    onChange={(e) => updateRule(index, { priority: e.target.value })}
                  />
                </div>
              </div>

              {/* 조건 에디터 (AND 조합) */}
              <div role="group" aria-label={t('rule.conditions')} className="mt-4 flex flex-col gap-2">
                <p className="text-sm font-medium text-fg">{t('rule.conditions')}</p>
                {draft.conditions.map((cond, ci) => (
                  <div key={ci} className="flex flex-wrap items-center gap-2">
                    <select
                      className={`${selectClass} max-w-40`}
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
                          {t(conditionFieldKey(field))}
                        </option>
                      ))}
                    </select>
                    <select
                      className={`${selectClass} max-w-28`}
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
                    <Input
                      type="text"
                      value={cond.value}
                      aria-label={t('rule.conditionValue', { index: ci + 1 })}
                      onChange={(e) => updateCondition(index, ci, { value: e.target.value })}
                      placeholder={t('rule.conditionValuePlaceholder')}
                      className="max-w-56 flex-1"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-danger hover:bg-danger/10 hover:text-danger"
                      onClick={() => removeCondition(index, ci)}
                      aria-label={`${t('rule.conditions')} ${ci + 1} ${t('common.delete')}`}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden />
                    </Button>
                  </div>
                ))}
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addCondition(index)}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden />
                    {t('rule.addCondition')}
                  </Button>
                </div>
              </div>

              {/* 효과 에디터 */}
              <div role="group" aria-label={t('rule.effects')} className="mt-4 flex flex-col gap-2">
                <p className="text-sm font-medium text-fg">{t('rule.effects')}</p>
                {draft.effects.map((effect, ei) => (
                  <div
                    key={ei}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2"
                  >
                    <select
                      className={`${selectClass} max-w-44`}
                      value={effect.type}
                      aria-label={t('rule.effectType', { index: ei + 1 })}
                      onChange={(e) =>
                        updateEffect(index, ei, { type: e.target.value as EffectDraft['type'] })
                      }
                    >
                      {EFFECT_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {t(effectTypeKey(type))}
                        </option>
                      ))}
                    </select>
                    {effect.type === 'add_points' && (
                      <Input
                        type="number"
                        value={effect.points}
                        aria-label={t('rule.effectPoints')}
                        onChange={(e) => updateEffect(index, ei, { points: e.target.value })}
                        className="max-w-28"
                      />
                    )}
                    {effect.type === 'multiply' && (
                      <>
                        <Input
                          type="number"
                          step="0.1"
                          value={effect.factor}
                          aria-label={t('rule.effectFactor')}
                          onChange={(e) => updateEffect(index, ei, { factor: e.target.value })}
                          className="max-w-24"
                        />
                        <select
                          className={`${selectClass} max-w-36`}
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
                      </>
                    )}
                    {effect.type === 'set_bonus' && (
                      <>
                        <Input
                          type="text"
                          value={effect.bonus}
                          aria-label={t('rule.effectBonusName')}
                          onChange={(e) => updateEffect(index, ei, { bonus: e.target.value })}
                          className="max-w-36"
                        />
                        <Input
                          type="number"
                          value={effect.points}
                          aria-label={t('rule.effectPoints')}
                          onChange={(e) => updateEffect(index, ei, { points: e.target.value })}
                          className="max-w-24"
                        />
                      </>
                    )}
                    {effect.type === 'decay_apply' && (
                      <select
                        className={`${selectClass} max-w-32`}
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
                      <>
                        <select
                          className={`${selectClass} max-w-36`}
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
                        <Input
                          type="text"
                          value={effect.message}
                          aria-label={t('rule.effectMessage')}
                          onChange={(e) => updateEffect(index, ei, { message: e.target.value })}
                          className="max-w-56 flex-1"
                        />
                      </>
                    )}
                    {effect.type === 'emit_trigger' && (
                      <select
                        className={`${selectClass} max-w-44`}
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
                            {t(triggerKey(trigger))}
                          </option>
                        ))}
                      </select>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-danger hover:bg-danger/10 hover:text-danger"
                      onClick={() => removeEffect(index, ei)}
                      aria-label={`${t('rule.effects')} ${ei + 1} ${t('common.delete')}`}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden />
                    </Button>
                  </div>
                ))}
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addEffect(index)}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden />
                    {t('rule.addEffect')}
                  </Button>
                </div>
              </div>

              {/* limits 필드 (FR-CU6) */}
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <div className={fieldClass}>
                  <Label htmlFor={`rule-${index}-max-activations`}>{t('rule.maxActivations')}</Label>
                  <Input
                    id={`rule-${index}-max-activations`}
                    type="number"
                    min={1}
                    value={draft.maxActivations}
                    onChange={(e) => updateRule(index, { maxActivations: e.target.value })}
                    placeholder={t('rule.unlimited')}
                  />
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`rule-${index}-max-points`}>{t('rule.maxPointsPerHour')}</Label>
                  <Input
                    id={`rule-${index}-max-points`}
                    type="number"
                    min={0}
                    value={draft.maxPointsPerHour}
                    onChange={(e) => updateRule(index, { maxPointsPerHour: e.target.value })}
                    placeholder={t('rule.unlimited')}
                  />
                </div>
              </div>

              <div className="mt-4 flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-danger hover:bg-danger/10 hover:text-danger"
                  onClick={() => removeRule(index)}
                  aria-label={t('rule.remove', { index: index + 1 })}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  {t('rule.removeShort')}
                </Button>
              </div>
            </fieldset>
          ))}

          {drafts.length > 0 && (
            <>
              <Separator />
              <div className="flex justify-end">
                <Button type="submit" disabled={saving}>
                  {saving ? t('rule.saving') : t('common.save')}
                </Button>
              </div>
            </>
          )}
        </form>

        {/* 시뮬레이터 (FR-CU4) — 영속화 없음 */}
        <form
          onSubmit={handleSimulate}
          aria-labelledby="rules-simulator-heading"
          className="flex flex-col gap-3"
        >
          <Separator />
          <h3 id="rules-simulator-heading" className="flex items-center gap-2 text-sm font-semibold text-fg">
            {t('rule.simulateTitle')}
            <Badge variant="muted">{t('rule.noPersistence')}</Badge>
          </h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className={fieldClass}>
              <Label htmlFor="rules-sim-trigger">{t('rule.simulateTrigger')}</Label>
              <select
                id="rules-sim-trigger"
                className={selectClass}
                value={simTrigger}
                onChange={(e) => setSimTrigger(e.target.value as RuleTrigger)}
              >
                {TRIGGERS.map((trigger) => (
                  <option key={trigger} value={trigger}>
                    {t(triggerKey(trigger))}
                  </option>
                ))}
              </select>
            </div>
            <div className={fieldClass}>
              <Label htmlFor="rules-sim-subject">{t('rule.simulateSubject')}</Label>
              <Textarea
                id="rules-sim-subject"
                value={simSubject}
                onChange={(e) => setSimSubject(e.target.value)}
                rows={4}
                aria-label={t('rule.simulateSubject')}
              />
            </div>
          </div>
          <div>
            <Button type="submit" variant="outline" size="sm" disabled={simulating}>
              {simulating ? t('rule.simulating') : t('rule.simulateRun')}
            </Button>
          </div>

          {simError && (
            <p className="text-sm text-danger" role="alert">
              {simError}
            </p>
          )}

          {simResult && (
            <div aria-live="polite" className="flex flex-col gap-3">
              <section aria-label={t('rule.simEvents')}>
                <p className="mb-1 text-sm font-medium text-fg">
                  {t('rule.simEvents')} ({simResult.events.length})
                </p>
                {simResult.events.length === 0 ? (
                  <p className="text-sm text-muted">{t('rule.simEmpty')}</p>
                ) : (
                  <ul className="flex list-none flex-col gap-1.5 p-0">
                    {simResult.events.map((simEvent, i) => (
                      <li key={i} className="flex items-center gap-2 text-sm">
                        <code className="rounded bg-surface-2 px-1.5 py-0.5 text-xs text-accent">
                          {simEvent.type} +{simEvent.pointsDelta}
                        </code>
                        <span className="text-xs text-muted">{simEvent.idempotencyKey}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              {simResult.notifications.length > 0 && (
                <section aria-label={t('rule.simNotifications')}>
                  <p className="mb-1 text-sm font-medium text-fg">
                    {t('rule.simNotifications')} ({simResult.notifications.length})
                  </p>
                  <ul className="flex list-none flex-col gap-1.5 p-0">
                    {simResult.notifications.map((n, i) => (
                      <li key={i} className="text-sm text-muted">
                        [{n.channel}] {n.message}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {simResult.suppressed.length > 0 && (
                <section aria-label={t('rule.simSuppressed')}>
                  <p className="mb-1 text-sm font-medium text-fg">
                    {t('rule.simSuppressed')} ({simResult.suppressed.length})
                  </p>
                  <ul className="flex list-none flex-col gap-1.5 p-0">
                    {simResult.suppressed.map((s, i) => (
                      <li key={i} className="flex items-center gap-2 text-sm text-muted">
                        <code className="rounded bg-surface-2 px-1.5 py-0.5 text-xs">
                          {s.ruleId}
                        </code>
                        {t(SUPPRESSED_REASON_KEY[s.reason] ?? `rule.suppressed${s.reason}`)}
                        {s.detail ? ` (${s.detail})` : ''}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {simResult.events.length === 0 &&
                simResult.notifications.length === 0 &&
                simResult.suppressed.length === 0 && (
                  <p className="text-sm text-muted">{t('rule.simEmpty')}</p>
                )}
            </div>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

export default AdminRulesPanel;