import { useState, type FormEvent } from 'react';
import type { ServiceProtocol } from '@flagstorm/shared';
import type { CreateServiceInput } from '../api/servicesClient';
import { useI18n } from '../i18n';

export interface AttackDefenseCreateFormProps {
  submitting?: boolean;
  /** 이벤트가 액션 불가 상태(finished/archived 등) — 입력/제출 비활성화 */
  disabled?: boolean;
  error?: string | null;
  onSubmit: (input: CreateServiceInput) => void;
}

/**
 * A&D 서비스 생성 폼 (FR-A6): 이름/프로토콜/포트/가중치/헬스체크 타입.
 * 헬스체크 세부(path/expectStatus 등)는 서버 기본값으로 생성된다.
 */
export function AttackDefenseCreateForm({
  submitting = false,
  disabled = false,
  error,
  onSubmit,
}: AttackDefenseCreateFormProps) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState<ServiceProtocol>('http');
  const [internalPort, setInternalPort] = useState('8080');
  const [attackWeight, setAttackWeight] = useState('1');
  const [defenseWeight, setDefenseWeight] = useState('1');
  const [healthcheckType, setHealthcheckType] = useState<'http' | 'tcp'>('http');

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const port = Number.parseInt(internalPort, 10);
    if (!name.trim() || !Number.isInteger(port) || port < 1 || port > 65535) return;
    onSubmit({
      name: name.trim(),
      protocol,
      internalPort: port,
      healthcheck:
        healthcheckType === 'http'
          ? { type: 'http', path: '/' }
          : { type: 'tcp', port },
      weights: {
        attack: Number.parseFloat(attackWeight) || 1,
        defense: Number.parseFloat(defenseWeight) || 1,
      },
    });
    setName('');
  }

  return (
    <form className="form ad-create-form" onSubmit={handleSubmit} aria-label={t('ad.create.heading')}>
      <h3>{t('ad.create.heading')}</h3>
      <label className="form-field">
        <span>{t('ad.serviceName')}</span>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('ad.serviceNamePlaceholder')}
          required
          maxLength={100}
          disabled={disabled}
        />
      </label>
      <label className="form-field">
        <span>{t('ad.serviceProtocol')}</span>
        <select
          value={protocol}
          onChange={(e) => setProtocol(e.target.value as ServiceProtocol)}
          disabled={disabled}
        >
          <option value="http">HTTP</option>
          <option value="tcp">TCP</option>
          <option value="udp">UDP</option>
        </select>
      </label>
      <label className="form-field">
        <span>{t('ad.servicePort')}</span>
        <input
          type="number"
          value={internalPort}
          onChange={(e) => setInternalPort(e.target.value)}
          min={1}
          max={65535}
          required
          disabled={disabled}
        />
      </label>
      <label className="form-field">
        <span>{t('ad.attackWeight')}</span>
        <input
          type="number"
          value={attackWeight}
          onChange={(e) => setAttackWeight(e.target.value)}
          min={0.1}
          max={100}
          step={0.1}
          disabled={disabled}
        />
      </label>
      <label className="form-field">
        <span>{t('ad.defenseWeight')}</span>
        <input
          type="number"
          value={defenseWeight}
          onChange={(e) => setDefenseWeight(e.target.value)}
          min={0.1}
          max={100}
          step={0.1}
          disabled={disabled}
        />
      </label>
      <label className="form-field">
        <span>{t('ad.healthcheckType')}</span>
        <select
          value={healthcheckType}
          onChange={(e) => setHealthcheckType(e.target.value as 'http' | 'tcp')}
          disabled={disabled}
        >
          <option value="http">HTTP</option>
          <option value="tcp">TCP</option>
        </select>
      </label>
      {error && <p className="form-error">{error}</p>}
      <button
        type="submit"
        className="btn btn-primary"
        disabled={submitting || disabled}
      >
        {submitting ? t('ad.creating') : t('ad.createSubmit')}
      </button>
    </form>
  );
}