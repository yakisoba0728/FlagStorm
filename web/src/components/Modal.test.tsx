import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { Modal } from './Modal';

/**
 * Modal 접근성 검증 (NFR-4: WCAG 2.1 AA 핵심 동작).
 * Modal.tsx가 구현한 포커스 트랩/Escape 닫기/초기 포커스/포커스 복원을
 * 문서화된 계약으로 고정한다 — 다른 모달 컴포넌트(CreateEventModal 등)가
 * 이 계약에 의존한다.
 */

function renderModal(overrides: { onClose?: () => void; title?: string } = {}) {
  const onClose = overrides.onClose ?? vi.fn();
  render(
    <I18nProvider userLocale="en">
      <Modal title={overrides.title ?? 'Test dialog'} onClose={onClose}>
        <button type="button">First action</button>
        <input aria-label="Text field" />
        <button type="button">Last action</button>
      </Modal>
    </I18nProvider>,
  );
  return {
    onClose,
    dialog: screen.getByRole('dialog'),
    // 헤더의 Close 버튼이 DOM상 첫 포커스 가능 요소다 (modal-header가 먼저 렌더)
    close: screen.getByRole('button', { name: 'Close' }),
    first: screen.getByRole('button', { name: 'First action' }),
    input: screen.getByRole('textbox', { name: 'Text field' }),
    last: screen.getByRole('button', { name: 'Last action' }),
  };
}

describe('Modal (NFR-4 접근성)', () => {
  it('role=dialog + aria-modal + aria-labelledby(제목) — 스크린리더 시맨틱', () => {
    const { dialog } = renderModal({ title: 'Create event' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('aria-labelledby');
    const titleEl = document.getElementById(
      dialog.getAttribute('aria-labelledby') as string,
    );
    expect(titleEl).not.toBeNull();
    expect(titleEl?.textContent).toBe('Create event');
  });

  it('열릴 때 첫 포커스 가능 요소로 포커스가 이동한다', () => {
    // 첫 포커스 가능 요소 = 헤더의 Close 버튼 (자식보다 먼저 렌더)
    const { close } = renderModal();
    expect(document.activeElement).toBe(close);
  });

  it('Escape → onClose 호출 (닫기)', () => {
    const { onClose } = renderModal();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('닫기 버튼 클릭 → onClose 호출', () => {
    const { onClose } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('백드롭 클릭 → onClose, 내부 클릭 → 호출 안 함', () => {
    const { onClose, dialog, first } = renderModal();
    // 내부 요소 클릭 — 닫히지 않음
    fireEvent.click(first);
    expect(onClose).not.toHaveBeenCalled();
    // 백드롭 클릭 — 닫힘
    fireEvent.click(dialog.parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('포커스 트랩: Tab이 마지막 요소에서 첫 요소로 래핑된다', () => {
    const { close, last } = renderModal();
    // 마지막 요소에 포커스를 두고 Tab — 트랩 로직이 첫 요소(Close)로 되돌린다
    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
  });

  it('포커스 트랩: Shift+Tab이 첫 요소에서 마지막 요소로 래핑된다', () => {
    const { close, last } = renderModal();
    // 첫 포커스 가능 요소(Close)에서 Shift+Tab — 마지막 요소로 래핑
    close.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it('언마운트 시 이전 포커스 위치로 복원된다', () => {
    // 모달 밖의 트리거 버튼에 포커스를 두고 모달을 연 뒤 닫는다
    const trigger = document.createElement('button');
    trigger.textContent = 'Open modal trigger';
    document.body.append(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const { unmount } = render(
      <I18nProvider userLocale="en">
        <Modal title="Restore test" onClose={vi.fn()}>
          <button type="button">Inner</button>
        </Modal>
      </I18nProvider>,
    );
    expect(document.activeElement).not.toBe(trigger);

    unmount();
    // cleanup: 모달 언마운트 시 previouslyFocused.current로 포커스 복원
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('자식 없이 렌더되어도 포커스 가능 요소 포커스 실패 없이 마운트된다', () => {
    render(
      <I18nProvider userLocale="en">
        <Modal title="Empty body" onClose={vi.fn()}>
          {null}
        </Modal>
      </I18nProvider>,
    );
    // 포커스 가능 자식이 없으면 dialog 자체(tabIndex=-1)로 폴백 — 크래시 없음
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});