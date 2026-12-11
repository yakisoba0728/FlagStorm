import { useState, type FormEvent } from 'react';
import type { CompetitionMode } from '@flagstorm/shared';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Input, Label, Textarea } from './ui/field';

const ALL_MODES: CompetitionMode[] = [
  'jeopardy',
  'attack_defense',
  'koth',
  'hybrid',
  'cyber_range',
  'training',
];

function slugifyName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9가-힣]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/**
 * 대회 생성 다이얼로그 — 이름/슬러그/모드/일정(선택).
 * 슬러그는 이름 입력에서 자동 제안(수정 가능). 제출 성공 시 토스트 + 콜백.
 */
export function CreateEventDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (slug: string) => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [modes, setModes] = useState<CompetitionMode[]>(['jeopardy']);
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const valid = name.trim().length > 0 && slug.trim().length > 0 && modes.length > 0;

  const toggleMode = (mode: CompetitionMode) => {
    setModes((prev) =>
      prev.includes(mode) ? prev.filter((m) => m !== mode) : [...prev, mode],
    );
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const created = await api.createEvent({
        slug: slug.trim(),
        name: name.trim(),
        description: description.trim() || undefined,
        modes,
        startsAt: startsAt ? new Date(startsAt).toISOString() : undefined,
        endsAt: endsAt ? new Date(endsAt).toISOString() : undefined,
      });
      onCreated(created.slug);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('home.createEventTitle')}</DialogTitle>
          <DialogDescription>{t('home.subheading')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="mt-4 flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="event-name">{t('home.eventName')}</Label>
            <Input
              id="event-name"
              value={name}
              required
              onChange={(e) => {
                setName(e.target.value);
                if (!slugTouched) setSlug(slugifyName(e.target.value));
              }}
              placeholder="Autumn CTF 2026"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="event-slug">{t('home.eventSlug')}</Label>
            <Input
              id="event-slug"
              value={slug}
              required
              onChange={(e) => {
                setSlug(e.target.value);
                setSlugTouched(true);
              }}
            />
            <p className="text-xs text-muted">{t('home.eventSlugHint')}</p>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="event-desc">{t('home.eventDescription')}</Label>
            <Textarea
              id="event-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label id="event-modes-label">{t('home.eventModes')}</Label>
            {/* 모드 다중 선택 — 실제 체크박스 시맨틱(sr-only input + peer 스타일):
                라벨/체크 상태 접근성(getByLabel·check·toBeChecked) 확보 */}
            <div className="flex flex-wrap gap-2" role="group" aria-labelledby="event-modes-label">
              {ALL_MODES.map((mode) => (
                <label
                  key={mode}
                  className={cn(
                    'flex cursor-pointer items-center gap-2 rounded-lg border border-line px-3 py-1.5 text-sm text-muted transition-colors',
                    'has-[:checked]:border-primary/40 has-[:checked]:bg-primary/10 has-[:checked]:text-fg',
                    'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary/60',
                  )}
                >
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded accent-primary"
                    checked={modes.includes(mode)}
                    onChange={() => toggleMode(mode)}
                  />
                  {t(`home.modes.${mode}`)}
                </label>
              ))}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="event-start">{t('home.schedule')} · {t('common.optional')}</Label>
              <Input
                id="event-start"
                type="datetime-local"
                value={startsAt}
                onChange={(e) => setStartsAt(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="event-end">{t('home.schedule')} · {t('common.optional')}</Label>
              <Input
                id="event-end"
                type="datetime-local"
                value={endsAt}
                onChange={(e) => setEndsAt(e.target.value)}
              />
            </div>
          </div>

          {error ? (
            <p className="text-sm text-danger" role="alert">
              {error}
            </p>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={!valid || submitting}>
              {submitting ? t('home.creating') : t('home.createEventSubmit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}