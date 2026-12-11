import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AdService } from '../../api/servicesClient';
import { I18nProvider } from '../../i18n';
import { AdAttackSubmitForm } from './AdAttackSubmitForm';

function serviceFixture(overrides: Partial<AdService> = {}): AdService {
  return {
    id: 'svc-1',
    eventId: 'event-1',
    teamId: 'team-1',
    name: 'web-service',
    protocol: 'http',
    internalPort: 8080,
    publicHost: null,
    healthcheck: { type: 'http', path: '/' },
    weights: { attack: 1, defense: 1 },
    status: 'running',
    lastCheckAt: null,
    lastCheckOk: null,
    restartCount: 0,
    createdAt: new Date().toISOString(),
    teamSlug: 'red',
    ...overrides,
  };
}

const SERVICES = [serviceFixture(), serviceFixture({ id: 'svc-2', name: 'api-service' })];

function renderForm(
  props: Partial<React.ComponentProps<typeof AdAttackSubmitForm>> = {},
) {
  const onSubmit = props.onSubmit ?? vi.fn();
  render(
    <I18nProvider userLocale="ko">
      <AdAttackSubmitForm
        services={props.services ?? SERVICES}
        targetServiceId={props.targetServiceId ?? ''}
        onTargetChange={props.onTargetChange ?? vi.fn()}
        onSubmit={onSubmit}
        {...props}
      />
    </I18nProvider>,
  );
  return { onSubmit };
}

describe('AdAttackSubmitForm', () => {
  it('서비스가 없으면 안내 문구를 표시한다', () => {
    renderForm({ services: [] });
    expect(
      screen.getByText('공격할 서비스가 없습니다. 먼저 서비스를 만들어 보세요'),
    ).toBeInTheDocument();
  });

  it('대상/근거 필드와 제출 버튼을 렌더한다', () => {
    renderForm();
    expect(screen.getByLabelText('공격 대상')).toBeInTheDocument();
    expect(screen.getByLabelText('근거')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '공격 제출' })).toBeInTheDocument();
  });

  it('대상이 선택되지 않으면 제출 버튼이 비활성이다', () => {
    renderForm({ targetServiceId: '' });
    expect(screen.getByRole('button', { name: '공격 제출' })).toBeDisabled();
  });

  it('대상 선택 + 근거 입력 후 제출 — 트림된 payload로 onSubmit 호출', () => {
    const { onSubmit } = renderForm({ targetServiceId: 'svc-1' });
    fireEvent.change(screen.getByLabelText('근거'), {
      target: { value: '  FLAG{pwned}  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: '공격 제출' }));
    expect(onSubmit).toHaveBeenCalledWith('FLAG{pwned}');
  });

  it('제출 성공(true) — 근거 입력을 클리어한다', async () => {
    renderForm({ targetServiceId: 'svc-1', onSubmit: vi.fn(async () => true) });
    fireEvent.change(screen.getByLabelText('근거'), { target: { value: 'FLAG{ok}' } });
    fireEvent.click(screen.getByRole('button', { name: '공격 제출' }));
    await waitFor(() =>
      expect((screen.getByLabelText('근거') as HTMLTextAreaElement).value).toBe(''),
    );
  });

  it('제출 실패(false) — 근거 입력을 보존한다 (리뷰 L10)', async () => {
    renderForm({ targetServiceId: 'svc-1', onSubmit: vi.fn(async () => false) });
    fireEvent.change(screen.getByLabelText('근거'), { target: { value: 'FLAG{keep}' } });
    fireEvent.click(screen.getByRole('button', { name: '공격 제출' }));
    await waitFor(() => expect(screen.getByLabelText('근거')).toBeEnabled());
    expect((screen.getByLabelText('근거') as HTMLTextAreaElement).value).toBe(
      'FLAG{keep}',
    );
  });

  it('빈 근거로는 제출하지 않는다', () => {
    const { onSubmit } = renderForm({ targetServiceId: 'svc-1' });
    fireEvent.click(screen.getByRole('button', { name: '공격 제출' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('disabled — 입력/제출 비활성 (이벤트 종료 상태 반사)', () => {
    renderForm({ disabled: true, targetServiceId: 'svc-1' });
    expect(screen.getByLabelText('근거')).toBeDisabled();
    expect(screen.getByRole('button', { name: '공격 제출' })).toBeDisabled();
  });
});