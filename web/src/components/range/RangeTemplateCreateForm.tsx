import { useState, type FormEvent } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../ui/card';
import { Input, Label } from '../ui/field';

export interface RangeTemplateCreateFormProps {
  submitting?: boolean;
  onSubmit: (input: { slug: string; name: string; image: string }) => void;
}

/**
 * 레인지 템플릿 생성 폼 (FR-C1, organizer/admin) — 슬러그/이름/컨테이너
 * 이미지. 토폴로지·쿼터·목표는 서버 기본값으로 생성된다.
 */
export function RangeTemplateCreateForm({
  submitting = false,
  onSubmit,
}: RangeTemplateCreateFormProps) {
  const { t } = useI18n();
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [image, setImage] = useState('');

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!slug.trim() || !name.trim() || submitting) return;
    onSubmit({ slug: slug.trim(), name: name.trim(), image: image.trim() });
  }

  return (
    <Card>
      <form onSubmit={handleSubmit} aria-label={t('range.createHeading')}>
        <CardHeader>
          <CardTitle>{t('range.createHeading')}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="range-create-slug">{t('range.createSlug')}</Label>
            <Input
              id="range-create-slug"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="my-range"
              required
              data-testid="range-create-slug"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="range-create-name">{t('range.createName')}</Label>
            <Input
              id="range-create-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="My Range"
              required
              data-testid="range-create-name"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="range-create-image">{t('range.createImage')}</Label>
            <Input
              id="range-create-image"
              value={image}
              onChange={(e) => setImage(e.target.value)}
              placeholder="nginx:alpine"
              data-testid="range-create-image"
            />
          </div>
        </CardContent>
        <CardFooter className="justify-end">
          <Button type="submit" disabled={submitting} data-testid="range-create-submit">
            {submitting ? t('range.creating') : t('range.createSubmit')}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}