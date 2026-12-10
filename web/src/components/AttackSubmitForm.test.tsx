import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AdService } from '../api/servicesClient';
import { I18nProvider } from '../i18n';
import { AttackSubmitForm } from './AttackSubmitForm';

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
    ...overrides,
  };
}

function renderForm(
  props: Partial<React.ComponentProps<typeof AttackSubmitForm>> = {},
) {
  const onSubmit = props.onSubmit ?? vi.fn();
  const onTargetChange = props.onTargetChange ?? vi.fn();
  render(
    <I18nProvider userLocale="ko">
      <AttackSubmitForm
        services={[serviceFixture()]}
        targetServiceId=""
        onTargetChange={onTargetChange}
        onSubmit={onSubmit}
        {...props}
      />
    </I18nProvider>,
  );
  return { onSubmit, onTargetChange };
}

describe('AttackSubmitForm', () => {
  it('서비스 없음 — 빈 상태 안내 (폼 미렌더)', () => {
    render(
      <I18nProvider userLocale="ko">
        <AttackSubmitForm
          services={[]}
          targetServiceId=""
          onTargetChange={vi.fn()}
          onSubmit={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(
      screen.getByText('공격할 서비스가 없습니다. 먼저 서비스를 만들어 보세요'),
    ).toBeInTheDocument();
  });

  it('대상 미선택 — 제출 버튼 비활성', () => {
    renderForm({ targetServiceId: '' });
    expect(
      screen.getByRole('button', { name: '공격 제출' }),
    ).toBeDisabled();
  });

  it('대상 선택 + 근거 입력 제출 — onSubmit(payload) 호출', () => {
    const { onSubmit } = renderForm({
      targetServiceId: 'svc-1',
      services: [serviceFixture()],
    });
    fireEvent.change(screen.getByLabelText('근거'), {
      target: { value: 'FLAG{e2e_attack}' },
    });
    fireEvent.click(screen.getByRole('button', { name: '공격 제출' }));
    expect(onSubmit).toHaveBeenCalledWith('FLAG{e2e_attack}');
  });

  it('대상 셀렉트 변경 — onTargetChange 호출 (카드 공격 버튼 사전 선택)', () => {
    const { onTargetChange } = renderForm();
    fireEvent.change(screen.getByLabelText('공격 대상'), {
      target: { value: 'svc-1' },
    });
    expect(onTargetChange).toHaveBeenCalledWith('svc-1');
  });

  it('disabled — 입력과 제출 버튼 비활성 (이벤트 종료 상태 반사)', () => {
    renderForm({ targetServiceId: 'svc-1', disabled: true });
    expect(screen.getByLabelText('공격 대상')).toBeDisabled();
    expect(screen.getByLabelText('근거')).toBeDisabled();
    expect(screen.getByRole('button', { name: '공격 제출' })).toBeDisabled();
  });

  it('제출 실패(onSubmit이 false 반환) — 근거 입력 보존 (리뷰 L10)', async () => {
    const onSubmit = vi.fn(async () => false);
    render(
      <I18nProvider userLocale="ko">
        <AttackSubmitForm
          services={[serviceFixture()]}
          targetServiceId="svc-1"
          onTargetChange={vi.fn()}
          onSubmit={onSubmit}
        />
      </I18nProvider>,
    );
    fireEvent.change(screen.getByLabelText('근거'), {
      target: { value: 'FLAG{keep_me}' },
    });
    fireEvent.click(screen.getByRole('button', { name: '공격 제출' }));
    // Promise 해결(microtask) 후에도 사용자 입력이 보존되어야 한다
    await act(async () => {
      await Promise.resolve();
    });
    expect(onSubmit).toHaveBeenCalledWith('FLAG{keep_me}');
    expect(screen.getByLabelText('근거')).toHaveValue('FLAG{keep_me}');
  });

  it('제출 성공(onSubmit이 true 반환) — 근거 입력 클리어', async () => {
    const onSubmit = vi.fn(async () => true);
    render(
      <I18nProvider userLocale="ko">
        <AttackSubmitForm
          services={[serviceFixture()]}
          targetServiceId="svc-1"
          onTargetChange={vi.fn()}
          onSubmit={onSubmit}
        />
      </I18nProvider>,
    );
    fireEvent.change(screen.getByLabelText('근거'), {
      target: { value: 'FLAG{success}' },
    });
    fireEvent.click(screen.getByRole('button', { name: '공격 제출' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(onSubmit).toHaveBeenCalledWith('FLAG{success}');
    expect(screen.getByLabelText('근거')).toHaveValue('');
  });
});