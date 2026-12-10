/**
 * 하이브리드 페이즈 에디터 (M4 T8, docs/04-m4-plan.md §6.1).
 *
 * 세로 순서 목록으로 페이즈를 편집한다: 이름, 모드 셀렉트(3종), 가중치/정규화/
 * 진출조건 인라인 폼, 스케줄 시각. 하단에 집계 전략 요약 미리보기를 표시하고,
 * 저장 시 PUT /events/:slug/phases로 교체한다 (검증 오류는 인라인 표시).
 *
 * i18n: 모든 문자열은 t('phase.*') 키 (NFR-5 — ko/en 리소스는 i18n 소유자가
 * 추가한다. 키가 없으면 t()가 키 문자열을 폴백으로 반환한다).
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Phase, PhaseMode } from '@flagstorm/shared';
import { api, ApiError } from '../api/client';
import { phasesApi, type PhaseInput } from '../api/phasesClient';
import { useI18n } from '../i18n';

const PHASE_MODES: PhaseMode[] = ['jeopardy', 'attack_defense', 'koth'];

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
    scheduledStartAt: phase.scheduledStartAt
      ? phase.scheduledStartAt.slice(0, 16)
      : '',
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

export interface PhaseEditorProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 페이즈 에디터 섹션 — AdminPage에 임베드된다 (M4 §6.1) */
export function PhaseEditor({ slug }: PhaseEditorProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<PhaseDraft[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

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
    setDrafts((prev) => [
      ...prev,
      emptyDraft((prev[prev.length - 1]?.order ?? 0) + 1),
    ]);
  }

  function removePhase(index: number) {
    setDirty(true);
    setDrafts((prev) => prev.filter((_, i) => i !== index));
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    if (saving || drafts.length === 0) return;
    setSaving(true);
    setMessage(null);
    try {
      const phases = await phasesApi.replacePhases(
        slug,
        drafts.map(draftToInput),
      );
      setMessage({ kind: 'ok', text: t('phase.saved') });
      setDirty(false);
      queryClient.setQueryData(['phases', slug], phases);
      void queryClient.invalidateQueries({ queryKey: ['phases', slug] });
    } catch (err) {
      setMessage({
        kind: 'error',
        text:
          err instanceof ApiError && err.message
            ? err.message
            : t('phase.saveError'),
      });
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

  if (phasesQuery.isError) {
    return (
      <section className="card" aria-labelledby="phase-editor-heading">
        <h2 id="phase-editor-heading" className="section-heading" style={{ marginTop: 0 }}>
          {t('phase.heading')}
        </h2>
        <p className="form-error">{t('phase.loadError')}</p>
      </section>
    );
  }

  return (
    <section className="card" aria-labelledby="phase-editor-heading">
      <h2 id="phase-editor-heading" className="section-heading" style={{ marginTop: 0 }}>
        {t('phase.heading')}
      </h2>

      {phasesQuery.isPending && <p>{t('common.loading')}</p>}

      {drafts.length === 0 && !phasesQuery.isPending && (
        <p className="page-subheading">{t('phase.noPhases')}</p>
      )}

      <form onSubmit={handleSave}>
        {drafts.map((draft, index) => (
          <fieldset
            key={index}
            className="field"
            style={{ marginBottom: '0.75rem' }}
            aria-label={t('phase.rowLabel', { index: index + 1 })}
          >
            <legend style={{ fontWeight: 600 }}>
              {t('phase.rowLabel', { index: index + 1 })}
              {draft.status && (
                <span className="hint-cost" style={{ marginLeft: '0.5rem' }}>
                  {t(`phase.status${draft.status.charAt(0).toUpperCase()}${draft.status.slice(1)}`)}
                </span>
              )}
            </legend>
            <div style={{ display: 'grid', gap: '0.4rem' }}>
              <label>
                {t('phase.slug')}
                <input
                  type="text"
                  value={draft.slug}
                  onChange={(e) => updateDraft(index, { slug: e.target.value })}
                  required
                  placeholder="qualifier"
                />
              </label>
              <label>
                {t('phase.name')}
                <input
                  type="text"
                  value={draft.name}
                  onChange={(e) => updateDraft(index, { name: e.target.value })}
                  required
                />
              </label>
              <label>
                {t('phase.mode')}
                <select
                  value={draft.mode}
                  onChange={(e) =>
                    updateDraft(index, { mode: e.target.value as PhaseMode })
                  }
                >
                  {PHASE_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {t(`phase.mode${mode.charAt(0).toUpperCase()}${mode.slice(1)}`)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t('phase.order')}
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={draft.order}
                  onChange={(e) =>
                    updateDraft(index, { order: Number(e.target.value) || 1 })
                  }
                />
              </label>
              <label>
                {t('phase.weight')}
                <input
                  type="number"
                  min={1}
                  max={1000}
                  value={draft.weight}
                  onChange={(e) => updateDraft(index, { weight: e.target.value })}
                  placeholder={t('phase.weightHint')}
                />
              </label>
              <label>
                {t('phase.normalize')}
                <select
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
              </label>
              <label>
                {t('phase.advanceTopN')}
                <input
                  type="number"
                  min={1}
                  value={draft.advanceTopN}
                  onChange={(e) =>
                    updateDraft(index, { advanceTopN: e.target.value })
                  }
                  placeholder={t('phase.optional')}
                />
              </label>
              <label>
                {t('phase.startBonus')}
                <input
                  type="number"
                  value={draft.startBonus}
                  onChange={(e) => updateDraft(index, { startBonus: e.target.value })}
                  placeholder={t('phase.optional')}
                />
              </label>
              <label>
                {t('phase.scheduleStart')}
                <input
                  type="datetime-local"
                  value={draft.scheduledStartAt}
                  onChange={(e) =>
                    updateDraft(index, { scheduledStartAt: e.target.value })
                  }
                />
              </label>
              <label>
                {t('phase.scheduleEnd')}
                <input
                  type="datetime-local"
                  value={draft.scheduledEndAt}
                  onChange={(e) =>
                    updateDraft(index, { scheduledEndAt: e.target.value })
                  }
                />
              </label>
              <button
                type="button"
                className="btn btn-small"
                onClick={() => removePhase(index)}
                aria-label={t('phase.remove', { index: index + 1 })}
              >
                {t('phase.removeShort')}
              </button>
            </div>
          </fieldset>
        ))}

        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem' }}>
          <button type="button" className="btn btn-small" onClick={addPhase}>
            {t('phase.add')}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={saving || drafts.length === 0}
          >
            {saving ? t('phase.saving') : t('common.save')}
          </button>
        </div>
      </form>

      {/* 집계 전략 요약 미리보기 (M4 §6.1) */}
      {drafts.length > 0 && (
        <p className="page-subheading" style={{ marginTop: '0.75rem', marginBottom: 0 }}>
          {t('phase.preview')}: {preview} · {t(`phase.strategy${strategy.charAt(0).toUpperCase()}${strategy.slice(1)}`)}
        </p>
      )}

      {message && (
        <p
          className="form-error"
          role="status"
          style={message.kind === 'ok' ? { color: 'var(--success)' } : undefined}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}

export default PhaseEditor;