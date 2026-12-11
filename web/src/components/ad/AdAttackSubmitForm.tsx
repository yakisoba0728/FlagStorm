import { useState, type FormEvent } from 'react';
import type { AdService } from '../../api/servicesClient';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Label, Textarea } from '../ui/field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';

export interface AdAttackSubmitFormProps {
  /** 공격 대상 후보 서비스 목록 */
  services: AdService[];
  /** 선택된 대상 서비스 id (제어 — 카드의 '공격' 버튼으로 사전 선택) */
  targetServiceId: string;
  onTargetChange: (serviceId: string) => void;
  submitting?: boolean;
  /** 이벤트가 액션 불가 상태(finished/archived 등) — 입력/제출 비활성화 */
  disabled?: boolean;
  error?: string | null;
  /**
   * 제출 핸들러 — false 반환(또는 reject와 동일한 시맨틱) 시 근거 입력을
   * 보존한다 (실패 시 사용자 텍스트 유실 방지). void/true면 클리어.
   */
  onSubmit: (payload: string) => void | boolean | Promise<void | boolean>;
}

/**
 * 공격 제출 폼 (FR-A3): 대상 서비스 선택 + 공격 근거(플래그) 입력.
 * 멱등성 키는 제출 시점에 생성된다 (client.newIdempotencyKey — 페이지 책임).
 * Dialog 안에 인라인 카드로 배치된다 (페이지 책임).
 */
export function AdAttackSubmitForm({
  services,
  targetServiceId,
  onTargetChange,
  submitting = false,
  disabled = false,
  error,
  onSubmit,
}: AdAttackSubmitFormProps) {
  const { t } = useI18n();
  const [evidence, setEvidence] = useState('');

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const payload = evidence.trim();
    if (!payload || !targetServiceId || submitting) return;
    // onSubmit이 false를 반환하면(제출 실패) 근거 입력을 보존한다.
    // 동기 void/true와 Promise<void|true> 모두 성공으로 간주하고 클리어.
    const result = onSubmit(payload);
    if (result instanceof Promise) {
      void result.then((ok) => {
        if (ok !== false) setEvidence('');
      });
    } else if (result !== false) {
      setEvidence('');
    }
  }

  if (services.length === 0) {
    return (
      <p className="mt-4 text-sm text-muted">{t('ad.attack.noServices')}</p>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      aria-label={t('ad.attack.heading')}
      className="mt-4 flex flex-col gap-4"
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="ad-attack-target-select">{t('ad.attack.target')}</Label>
        <Select
          value={targetServiceId || undefined}
          onValueChange={onTargetChange}
          disabled={disabled}
        >
          <SelectTrigger id="ad-attack-target-select">
            <SelectValue placeholder={t('ad.attack.targetPlaceholder')} />
          </SelectTrigger>
          <SelectContent>
            {services.map((service) => (
              <SelectItem key={service.id} value={service.id}>
                {service.teamSlug ? `${service.teamSlug} / ` : ''}
                {service.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="ad-attack-evidence">{t('ad.attack.evidence')}</Label>
        <Textarea
          id="ad-attack-evidence"
          value={evidence}
          onChange={(e) => setEvidence(e.target.value)}
          placeholder={t('ad.attack.evidencePlaceholder')}
          rows={3}
          required
          maxLength={5000}
          disabled={disabled}
        />
      </div>
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button
          type="submit"
          disabled={submitting || disabled || !targetServiceId}
          data-testid="ad-attack-submit"
        >
          {submitting ? t('ad.attack.submitting') : t('ad.attack.submit')}
        </Button>
      </div>
    </form>
  );
}