import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { AttackDefenseCreateForm } from './AttackDefenseCreateForm';
import type { CreateServiceInput } from '../api/servicesClient';

/**
 * A&D 서비스 생성 폼 테스트.
 * 회귀 방지: 제출 버튼이 원시 키 'ad.create'(객체)가 아닌 문자열 키
 * 'ad.createSubmit'으로 렌더되는지 단정한다 (리뷰 L1).
 */

function renderForm(
  props: Partial<React.ComponentProps<typeof AttackDefenseCreateForm>> = {},
) {
  const onSubmit = vi.fn<(input: CreateServiceInput) => void>();
  render(
    <I18nProvider userLocale="ko">
      <AttackDefenseCreateForm onSubmit={onSubmit} {...props} />
    </I18nProvider>,
  );
  return { onSubmit };
}

describe('AttackDefenseCreateForm', () => {
  it('제출 버튼이 원시 키가 아닌 한국어 라벨로 렌더된다 (ad.create 회귀)', () => {
    renderForm();
    const button = screen.getByRole('button', { name: '서비스 만들기' });
    expect(button).toBeInTheDocument();
    // 원시 키 폴백 버그 재현 방지 — 'ad.create' 원문이 버튼에 있으면 실패
    expect(screen.queryByRole('button', { name: 'ad.create' })).toBeNull();
  });

  it('유효한 입력 제출 — onSubmit에 정규화된 입력 전달', () => {
    const { onSubmit } = renderForm();
    fireEvent.change(screen.getByLabelText('서비스 이름'), {
      target: { value: 'my-web-service' },
    });
    fireEvent.click(screen.getByRole('button', { name: '서비스 만들기' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const input = onSubmit.mock.calls[0][0] as CreateServiceInput;
    expect(input.name).toBe('my-web-service');
    expect(input.protocol).toBe('http');
    expect(input.internalPort).toBe(8080);
    expect(input.healthcheck).toEqual({ type: 'http', path: '/' });
    expect(input.weights).toEqual({ attack: 1, defense: 1 });
  });

  it('이름이 비어 있으면 제출하지 않는다', () => {
    const { onSubmit } = renderForm();
    fireEvent.click(screen.getByRole('button', { name: '서비스 만들기' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submitting — 버튼 비활성 + 진행 중 라벨', () => {
    renderForm({ submitting: true });
    const button = screen.getByRole('button', { name: '만들기 중…' });
    expect(button).toBeDisabled();
  });

  it('disabled — 입력과 제출 버튼 모두 비활성 (이벤트 종료 상태 반사)', () => {
    renderForm({ disabled: true });
    expect(screen.getByLabelText('서비스 이름')).toBeDisabled();
    expect(screen.getByRole('button', { name: '서비스 만들기' })).toBeDisabled();
  });
});