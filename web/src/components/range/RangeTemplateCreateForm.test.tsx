import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { RangeTemplateCreateForm } from './RangeTemplateCreateForm';

function renderForm(
  props: Partial<React.ComponentProps<typeof RangeTemplateCreateForm>> = {},
) {
  const onSubmit = props.onSubmit ?? vi.fn();
  render(
    <I18nProvider userLocale="ko">
      <RangeTemplateCreateForm onSubmit={onSubmit} {...props} />
    </I18nProvider>,
  );
  return { onSubmit };
}

describe('RangeTemplateCreateForm', () => {
  it('슬러그/이름/이미지 필드와 제출 버튼을 렌더한다', () => {
    renderForm();
    expect(screen.getByLabelText('템플릿 슬러그')).toBeInTheDocument();
    expect(screen.getByLabelText('템플릿 이름')).toBeInTheDocument();
    expect(screen.getByLabelText('컨테이너 이미지')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '템플릿 생성' })).toBeInTheDocument();
  });

  it('유효한 제출 — 트림된 입력으로 onSubmit 호출', () => {
    const { onSubmit } = renderForm();
    fireEvent.change(screen.getByTestId('range-create-slug'), {
      target: { value: ' my-range ' },
    });
    fireEvent.change(screen.getByTestId('range-create-name'), {
      target: { value: 'My Range' },
    });
    fireEvent.change(screen.getByTestId('range-create-image'), {
      target: { value: 'nginx:alpine' },
    });
    fireEvent.click(screen.getByTestId('range-create-submit'));
    expect(onSubmit).toHaveBeenCalledWith({
      slug: 'my-range',
      name: 'My Range',
      image: 'nginx:alpine',
    });
  });

  it('슬러그 또는 이름이 비어 있으면 제출하지 않는다', () => {
    const { onSubmit } = renderForm();
    fireEvent.change(screen.getByTestId('range-create-name'), {
      target: { value: 'My Range' },
    });
    fireEvent.click(screen.getByTestId('range-create-submit'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('이미지는 선택 — 비워도 제출된다', () => {
    const { onSubmit } = renderForm();
    fireEvent.change(screen.getByTestId('range-create-slug'), {
      target: { value: 'db-range' },
    });
    fireEvent.change(screen.getByTestId('range-create-name'), {
      target: { value: 'DB Range' },
    });
    fireEvent.click(screen.getByTestId('range-create-submit'));
    expect(onSubmit).toHaveBeenCalledWith({
      slug: 'db-range',
      name: 'DB Range',
      image: '',
    });
  });

  it('submitting — 제출 중 라벨과 비활성 상태', () => {
    renderForm({ submitting: true });
    expect(screen.getByRole('button', { name: '생성 중…' })).toBeDisabled();
  });
});