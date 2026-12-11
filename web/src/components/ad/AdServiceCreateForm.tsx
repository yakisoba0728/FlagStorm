import { useState, type FormEvent } from 'react';
import type { ServiceProtocol } from '@flagstorm/shared';
import type { CreateServiceInput } from '../../api/servicesClient';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';

export interface AdServiceCreateFormProps {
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
export function AdServiceCreateForm({
  submitting = false,
  disabled = false,
  error,
  onSubmit,
}: AdServiceCreateFormProps) {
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
    <Card>
      <form onSubmit={handleSubmit} aria-label={t('ad.create.heading')}>
        <CardHeader>
          <CardTitle>{t('ad.create.heading')}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ad-create-name">{t('ad.serviceName')}</Label>
            <Input
              id="ad-create-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('ad.serviceNamePlaceholder')}
              required
              maxLength={100}
              disabled={disabled}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ad-create-protocol">{t('ad.serviceProtocol')}</Label>
            <Select
              value={protocol}
              onValueChange={(v) => setProtocol(v as ServiceProtocol)}
              disabled={disabled}
            >
              <SelectTrigger id="ad-create-protocol">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="http">HTTP</SelectItem>
                <SelectItem value="tcp">TCP</SelectItem>
                <SelectItem value="udp">UDP</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ad-create-port">{t('ad.servicePort')}</Label>
            <Input
              id="ad-create-port"
              type="number"
              value={internalPort}
              onChange={(e) => setInternalPort(e.target.value)}
              min={1}
              max={65535}
              required
              disabled={disabled}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ad-create-attack-weight">{t('ad.attackWeight')}</Label>
            <Input
              id="ad-create-attack-weight"
              type="number"
              value={attackWeight}
              onChange={(e) => setAttackWeight(e.target.value)}
              min={0.1}
              max={100}
              step={0.1}
              disabled={disabled}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ad-create-defense-weight">{t('ad.defenseWeight')}</Label>
            <Input
              id="ad-create-defense-weight"
              type="number"
              value={defenseWeight}
              onChange={(e) => setDefenseWeight(e.target.value)}
              min={0.1}
              max={100}
              step={0.1}
              disabled={disabled}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ad-create-healthcheck">{t('ad.healthcheckType')}</Label>
            <Select
              value={healthcheckType}
              onValueChange={(v) => setHealthcheckType(v as 'http' | 'tcp')}
              disabled={disabled}
            >
              <SelectTrigger id="ad-create-healthcheck">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="http">HTTP</SelectItem>
                <SelectItem value="tcp">TCP</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardContent>
        {error && (
          <p className="px-5 pb-2 text-sm text-danger" role="alert">
            {error}
          </p>
        )}
        <CardFooter className="justify-end">
          <Button type="submit" disabled={submitting || disabled}>
            {submitting ? t('ad.creating') : t('ad.createSubmit')}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}