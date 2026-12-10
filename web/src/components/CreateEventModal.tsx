import { useState, type FormEvent } from 'react';
import type { CompetitionMode, CreateEventRequest, Event } from '@flagstorm/shared';
import { api, ApiError } from '../api/client';
import { useI18n } from '../i18n';
import { Modal } from './Modal';

const ALL_MODES: CompetitionMode[] = [
  'jeopardy',
  'attack_defense',
  'koth',
  'hybrid',
  'cyber_range',
  'training',
];

/** 이름 → 슬러그 자동 생성 (소문자, 영숫자/하이픈만) */
export function slugifyName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export interface CreateEventModalProps {
  onClose: () => void;
  onCreated: (event: Event) => void;
}

/** 새 대회 생성 모달: 이름, 슬러그(자동), 모드 멀티셀렉트, 기본 로케일 */
export function CreateEventModal({ onClose, onCreated }: CreateEventModalProps) {
  const { t, locale: currentLocale } = useI18n();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [modes, setModes] = useState<CompetitionMode[]>(['jeopardy']);
  // 이벤트 기본 로케일 = 현재 UI 로케일 (NFR-5)
  const [locale, setLocale] = useState<'ko' | 'en'>(currentLocale);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleNameChange(value: string) {
    setName(value);
    if (!slugTouched) setSlug(slugifyName(value));
  }

  function toggleMode(mode: CompetitionMode) {
    setModes((prev) =>
      prev.includes(mode) ? prev.filter((m) => m !== mode) : [...prev, mode],
    );
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;
    if (!name.trim() || !slug.trim() || modes.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      const payload: CreateEventRequest = {
        slug: slug.trim(),
        name: name.trim(),
        description: description.trim() || undefined,
        modes,
        defaultLocale: locale,
      };
      const created = await api.createEvent(payload);
      onCreated(created);
    } catch (err) {
      setError(
        err instanceof ApiError && err.message ? err.message : t('common.error'),
      );
      setSubmitting(false);
    }
  }

  return (
    <Modal title={t('home.createEventTitle')} onClose={onClose}>
      <form onSubmit={handleSubmit}>
        <div className="field">
          <label htmlFor="event-name">{t('home.eventName')}</label>
          <input
            id="event-name"
            type="text"
            value={name}
            onChange={(e) => handleNameChange(e.target.value)}
            required
          />
        </div>
        <div className="field">
          <label htmlFor="event-slug">{t('home.eventSlug')}</label>
          <input
            id="event-slug"
            type="text"
            value={slug}
            onChange={(e) => {
              setSlugTouched(true);
              setSlug(e.target.value);
            }}
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            required
            aria-describedby="event-slug-hint"
          />
          {/* 힌트를 스크린리더에 연결 (aria-describedby — P3) */}
          <span id="event-slug-hint" className="visually-hidden">
            {t('home.eventSlugHint')}
          </span>
        </div>
        <div className="field">
          <label htmlFor="event-description">
            {t('home.eventDescription')} ({t('common.optional')})
          </label>
          <textarea
            id="event-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <fieldset className="field" style={{ border: 'none', padding: 0, margin: '0 0 0.9rem' }}>
          <legend style={{ fontWeight: 600, fontSize: '0.85rem', color: 'var(--text-muted)', marginBottom: '0.3rem' }}>
            {t('home.eventModes')}
          </legend>
          <div className="mode-checkboxes">
            {ALL_MODES.map((mode) => (
              <label key={mode}>
                <input
                  type="checkbox"
                  checked={modes.includes(mode)}
                  onChange={() => toggleMode(mode)}
                />
                {t(`home.modes.${mode}`)}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="field">
          <label htmlFor="event-locale">{t('home.eventLocale')}</label>
          <select
            id="event-locale"
            value={locale}
            onChange={(e) => setLocale(e.target.value as 'ko' | 'en')}
          >
            <option value="ko">{t('home.localeKo')}</option>
            <option value="en">{t('home.localeEn')}</option>
          </select>
        </div>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={submitting || modes.length === 0}>
          {submitting ? t('home.creating') : t('home.createEventSubmit')}
        </button>
      </form>
    </Modal>
  );
}