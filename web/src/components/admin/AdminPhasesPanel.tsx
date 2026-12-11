/**
 * 하이브리드 페이즈 에디터 (M4 T8) — 시스템 탭에 임베드된다.
 *
 * 세로 카드 목록으로 페이즈를 편집한다: 이름, 모드 셀렉트(3종), 가중치/정규화/
 * 진출조건 인라인 폼, 스케줄 시각. 하단에 집계 전략 요약 미리보기를 표시하고,
 * 저장 시 PUT /events/:slug/phases 로 교체한다 (검증 오류는 인라인 표시).
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, Trash2 } from 'lucide-react';
import type { Phase, PhaseMode, PhaseStatus } from '@flagstorm/shared';
import { api, ApiError } from '../../api/client';
import { phasesApi, type PhaseInput } from '../../api/phasesClient';
import { useI18n } from '../../i18n';
import { Badge, type BadgeProps } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { ErrorState, Separator, Skeleton } from '../ui/feedback';
import { Input, Label } from '../ui/field';
import { fieldClass, selectClass } from './adminClasses';

const PHASE_MODES: PhaseMode[] = ['jeopardy', 'attack_defense', 'koth'];

/** 페이즈 상태 → 배지 variant (의미 색 일관성) */
const PHASE_STATUS_VARIANT: Record<PhaseStatus, NonNullable<BadgeProps['variant']>> = {
  upcoming: 'outline',
  active: 'success',
  completed: 'muted',
  skipped: 'warning',
};

/** 에디터 내부 상태 — 서버 Phase의 편집 가능한 부분집합 */
interface PhaseDraft {
  slug: string;
  name: string;
  mode: PhaseMode;
  order: number;
  weight: string; // 빈 문자열 = 미설정
  normalize: 'none' | 'percent_of_max';
  advanceTopN: string; // 빈 문자열 = 미설정
  startBonus: string; // 빈 문자열 = 미설정
  scheduledStartAt: string; // datetime-local 값 (빈 문자열 = 미설정)
  scheduledEndAt: string;
  /** 기존 서버 페이즈의 런타임 상태 (신규는 undefined — 배지만 표시) */
  status?: Phase['status'];
}

function draftFromPhase(phase: Phase): PhaseDraft {
  return {
    slug: phase.slug,
    name: phase.name,
    mode: phase.mode,
    order: phase.order,
    weight:
      phase.config.scoring?.weight !== undefined
        ? String(phase.config.scoring.weight)
        : '',
    normalize: phase.config.scoring?.normalize ?? 'none',
    advanceTopN:
      phase.config.qualifier?.advanceTopN !== undefined
        ? String(phase.config.qualifier.advanceTopN)
        : '',
    startBonus:
      phase.config.startBonus !== undefined ? String(phase.config.startBonus) : '',
    scheduledStartAt: phase.scheduledStartAt ? phase.scheduledStartAt.slice(0, 16) : '',
    scheduledEndAt: phase.scheduledEndAt ? phase.scheduledEndAt.slice(0, 16) : '',
    status: phase.status,
  };
}

function draftToInput(draft: PhaseDraft, index: number): PhaseInput {
  const intOrUndefined = (value: string): number | undefined => {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isNaN(parsed) ? undefined : parsed;
  };
  const isoOrUndefined = (value: string): string | null | undefined => {
    if (value.trim() === '') return undefined;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  };
  const weight = intOrUndefined(draft.weight);
  const advanceTopN = intOrUndefined(draft.advanceTopN);
  const startBonus = intOrUndefined(draft.startBonus);
  return {
    slug: draft.slug.trim(),
    name: draft.name.trim(),
    mode: draft.mode,
    order: draft.order || index + 1,
    config: {
      scoring: {
        ...(weight !== undefined ? { weight } : {}),
        normalize: draft.normalize,
      },
      ...(advanceTopN !== undefined ? { qualifier: { advanceTopN } } : {}),
      ...(startBonus !== undefined ? { startBonus } : {}),
    },
    scheduledStartAt: isoOrUndefined(draft.scheduledStartAt) ?? null,
    scheduledEndAt: isoOrUndefined(draft.scheduledEndAt) ?? null,
  };
}

const emptyDraft = (order: number): PhaseDraft => ({
  slug: '',
  name: '',
  mode: 'jeopardy',
  order,
  weight: '',
  normalize: 'none',
  advanceTopN: '',
  startBonus: '',
  scheduledStartAt: '',
  scheduledEndAt: '',
});

function phaseStatusLabel(status: PhaseStatus): string {
  return `phase.status${status.charAt(0).toUpperCase()}${status.slice(1)}`;
}

export interface AdminPhasesPanelProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 페이즈 에디터 패널 — 시스템 탭에 임베드된다 (M4 §6.1) */
export function AdminPhasesPanel({ slug }: AdminPhasesPanelProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<PhaseDraft[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  const phasesQuery = useQuery({
    queryKey: ['phases', slug],
    queryFn: () => phasesApi.listPhases(slug),
    enabled: slug.length > 0,
  });
  // 집계 전략 미리보기용 이벤트 설정 (AdminPage와 동일 쿼리 키 — 캐시 공유)
  const eventQuery = useQuery({
    queryKey: ['event', slug],
    queryFn: () => api.getEvent(slug),
    enabled: slug.length > 0,
  });

  // 서버 데이터 수신 시 초기화 (사용자 편집 전에만 — dirty 가드)
  useEffect(() => {
    if (!dirty && phasesQuery.data) {
      setDrafts(phasesQuery.data.map(draftFromPhase));
    }
  }, [phasesQuery.data, dirty]);

  function updateDraft(index: number, patch: Partial<PhaseDraft>) {
    setDirty(true);
    setDrafts((prev) => prev.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  }

  function addPhase() {
    setDirty(true);
    setDrafts((prev) => [...prev, emptyDraft((prev[prev.length - 1]?.order ?? 0) + 1)]);
  }

  function removePhase(index: number) {
    setDirty(true);
    setDrafts((prev) => prev.filter((_, i) => i !== index));
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    if (saving || drafts.length === 0) return;
    setSaving(true);
    try {
      const phases = await phasesApi.replacePhases(slug, drafts.map(draftToInput));
      toast.success(t('phase.saved'));
      setDirty(false);
      queryClient.setQueryData(['phases', slug], phases);
      void queryClient.invalidateQueries({ queryKey: ['phases', slug] });
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('phase.saveError'),
      );
    } finally {
      setSaving(false);
    }
  }

  // 집계 전략 요약 미리보기 (M4 §6.1 — "예선 40% + 본선 60%, weighted")
  const strategy = eventQuery.data?.config.hybrid?.aggregateStrategy ?? 'sum';
  const preview = drafts
    .map((d) => {
      const name = d.name.trim() || d.slug.trim() || t('phase.untitled');
      const weight = d.weight.trim();
      return weight === '' ? name : `${name} ${weight}%`;
    })
    .join(' + ');

  return (
    <Card aria-labelledby="phase-editor-heading">
      <CardHeader className="flex-row items-center justify-between gap-3">
        <CardTitle id="phase-editor-heading">{t('phase.heading')}</CardTitle>
        {drafts.length > 0 && (
          <Button type="button" variant="outline" size="sm" onClick={addPhase}>
            <Plus className="h-3.5 w-3.5" aria-hidden />
            {t('phase.add')}
          </Button>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {phasesQuery.isError && (
          <ErrorState
            message={t('phase.loadError')}
            onRetry={() => void phasesQuery.refetch()}
          />
        )}

        {phasesQuery.isPending && (
          <div className="flex flex-col gap-2" aria-busy="true">
            {Array.from({ length: 2 }).map((_, i) => (
              <Skeleton key={i} className="h-24 w-full" />
            ))}
          </div>
        )}

        {drafts.length === 0 && !phasesQuery.isPending && (
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm text-muted">{t('phase.noPhases')}</p>
            <Button type="button" variant="outline" size="sm" onClick={addPhase}>
              <Plus className="h-3.5 w-3.5" aria-hidden />
              {t('phase.add')}
            </Button>
          </div>
        )}

        <form onSubmit={handleSave} className="flex flex-col gap-3">
          {drafts.map((draft, index) => (
            <fieldset
              key={index}
              className="m-0 rounded-lg border border-line bg-surface-2/40 p-4"
              aria-label={t('phase.rowLabel', { index: index + 1 })}
            >
              <legend className="flex items-center gap-2 px-1 text-sm font-semibold text-fg">
                {t('phase.rowLabel', { index: index + 1 })}
                {draft.status && (
                  <Badge variant={PHASE_STATUS_VARIANT[draft.status] ?? 'outline'}>
                    {t(phaseStatusLabel(draft.status))}
                  </Badge>
                )}
              </legend>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <div className={fieldClass}>
                  <Label htmlFor={`phase-${index}-slug`}>{t('phase.slug')}</Label>
                  <Input
                    id={`phase-${index}-slug`}
                    type="text"
                    value={draft.slug}
                    onChange={(e) => updateDraft(index, { slug: e.target.value })}
                    required
                    placeholder="qualifier"
                  />
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`phase-${index}-name`}>{t('phase.name')}</Label>
                  <Input
                    id={`phase-${index}-name`}
                    type="text"
                    value={draft.name}
                    onChange={(e) => updateDraft(index, { name: e.target.value })}
                    required
                  />
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`phase-${index}-mode`}>{t('phase.mode')}</Label>
                  <select
                    id={`phase-${index}-mode`}
                    className={selectClass}
                    value={draft.mode}
                    onChange={(e) => updateDraft(index, { mode: e.target.value as PhaseMode })}
                  >
                    {PHASE_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {t(`phase.mode${mode.charAt(0).toUpperCase()}${mode.slice(1)}`)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`phase-${index}-order`}>{t('phase.order')}</Label>
                  <Input
                    id={`phase-${index}-order`}
                    type="number"
                    min={1}
                    max={100}
                    value={draft.order}
                    onChange={(e) =>
                      updateDraft(index, { order: Number(e.target.value) || 1 })
                    }
                  />
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`phase-${index}-weight`}>{t('phase.weight')}</Label>
                  <Input
                    id={`phase-${index}-weight`}
                    type="number"
                    min={1}
                    max={1000}
                    value={draft.weight}
                    onChange={(e) => updateDraft(index, { weight: e.target.value })}
                    placeholder={t('phase.weightHint')}
                  />
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`phase-${index}-normalize`}>{t('phase.normalize')}</Label>
                  <select
                    id={`phase-${index}-normalize`}
                    className={selectClass}
                    value={draft.normalize}
                    onChange={(e) =>
                      updateDraft(index, {
                        normalize: e.target.value as PhaseDraft['normalize'],
                      })
                    }
                  >
                    <option value="none">{t('phase.normalizeNone')}</option>
                    <option value="percent_of_max">{t('phase.normalizePercent')}</option>
                  </select>
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`phase-${index}-advance`}>{t('phase.advanceTopN')}</Label>
                  <Input
                    id={`phase-${index}-advance`}
                    type="number"
                    min={1}
                    value={draft.advanceTopN}
                    onChange={(e) => updateDraft(index, { advanceTopN: e.target.value })}
                    placeholder={t('phase.optional')}
                  />
                </div>
                <div className={fieldClass}>
                  <Label htmlFor={`phase-${index}-bonus`}>{t('phase.startBonus')}</Label>
                  <Input
                    id={`phase-${index}-bonus`}
                    type="number"
                    value={draft.startBonus}
                    onChange={(e) => updateDraft(index, { startBonus: e.target.value })}
                    placeholder={t('phase.optional')}
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className={fieldClass}>
                    <Label htmlFor={`phase-${index}-start`}>{t('phase.scheduleStart')}</Label>
                    <Input
                      id={`phase-${index}-start`}
                      type="datetime-local"
                      value={draft.scheduledStartAt}
                      onChange={(e) =>
                        updateDraft(index, { scheduledStartAt: e.target.value })
                      }
                    />
                  </div>
                  <div className={fieldClass}>
                    <Label htmlFor={`phase-${index}-end`}>{t('phase.scheduleEnd')}</Label>
                    <Input
                      id={`phase-${index}-end`}
                      type="datetime-local"
                      value={draft.scheduledEndAt}
                      onChange={(e) =>
                        updateDraft(index, { scheduledEndAt: e.target.value })
                      }
                    />
                  </div>
                </div>
              </div>
              <div className="mt-3 flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-danger hover:bg-danger/10 hover:text-danger"
                  onClick={() => removePhase(index)}
                  aria-label={t('phase.remove', { index: index + 1 })}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  {t('phase.removeShort')}
                </Button>
              </div>
            </fieldset>
          ))}

          {drafts.length > 0 && (
            <>
              <Separator />
              <div className="flex flex-wrap items-center justify-between gap-3">
                {/* 집계 전략 요약 미리보기 (M4 §6.1) */}
                <p className="text-sm text-muted">
                  {t('phase.preview')}: {preview} ·{' '}
                  {t(`phase.strategy${strategy.charAt(0).toUpperCase()}${strategy.slice(1)}`)}
                </p>
                <Button type="submit" disabled={saving || drafts.length === 0}>
                  {saving ? t('phase.saving') : t('common.save')}
                </Button>
              </div>
            </>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

export default AdminPhasesPanel;