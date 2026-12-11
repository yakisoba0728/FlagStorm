import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { AdServiceCreateForm } from './AdServiceCreateForm';

function renderForm(
  props: Partial<React.ComponentProps<typeof AdServiceCreateForm>> = {},
) {
  const onSubmit = props.onSubmit ?? vi.fn();
  render(
    <I18nProvider userLocale="ko">
      <AdServiceCreateForm onSubmit={onSubmit} {...props} />
    </I18nProvider>,
  );
  return { onSubmit };
}

describe('AdServiceCreateForm', () => {
  it('라벨된 필드 6종을 렌더한다', () => {
    renderForm();
    expect(screen.getByLabelText('서비스 이름')).toBeInTheDocument();
    expect(screen.getByLabelText('프로토콜')).toBeInTheDocument();
    expect(screen.getByLabelText('포트')).toBeInTheDocument();
    expect(screen.getByLabelText('공격 가중치')).toBeInTheDocument();
    expect(screen.getByLabelText('방어 가중치')).toBeInTheDocument();
    expect(screen.getByLabelText('헬스체크 종류')).toBeInTheDocument();
  });

  it('유효한 제출 — 파싱된 입력으로 onSubmit 호출 후 이름 필드를 클리어한다', () => {
    const { onSubmit } = renderForm();
    fireEvent.change(screen.getByLabelText('서비스 이름'), {
      target: { value: 'my-web' },
    });
    fireEvent.change(screen.getByLabelText('포트'), { target: { value: '9090' } });
    fireEvent.click(screen.getByRole('button', { name: '서비스 만들기' }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'my-web',
        protocol: 'http',
        internalPort: 9090,
        healthcheck: { type: 'http', path: '/' },
        weights: { attack: 1, defense: 1 },
      }),
    );
    expect((screen.getByLabelText('서비스 이름') as HTMLInputElement).value).toBe('');
  });

  it('포트가 유효하지 않으면 제출하지 않는다', () => {
    const { onSubmit } = renderForm();
    fireEvent.change(screen.getByLabelText('서비스 이름'), {
      target: { value: 'my-web' },
    });
    fireEvent.change(screen.getByLabelText('포트'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: '서비스 만들기' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('이름이 비어 있으면 제출하지 않는다', () => {
    const { onSubmit } = renderForm();
    fireEvent.click(screen.getByRole('button', { name: '서비스 만들기' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('disabled — 입력/제출 비활성 (이벤트 종료 상태 반사)', () => {
    renderForm({ disabled: true });
    expect(screen.getByLabelText('서비스 이름')).toBeDisabled();
    expect(screen.getByRole('button', { name: '서비스 만들기' })).toBeDisabled();
  });

  it('submitting — 제출 중 라벨과 비활성 상태', () => {
    renderForm({ submitting: true });
    expect(
      screen.getByRole('button', { name: '만들기 중…' }),
    ).toBeDisabled();
  });

  it('error 프롭 — role=alert로 오류 메시지 표시', () => {
    renderForm({ error: '서비스 이름이 중복됩니다' });
    expect(screen.getByRole('alert')).toHaveTextContent('서비스 이름이 중복됩니다');
  });
});