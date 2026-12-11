import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  RangeEnvironment,
  RangeEnvironmentAction,
} from '../../api/rangesClient';
import { I18nProvider } from '../../i18n';
import { RangeEnvironmentCard, endpointHref } from './RangeEnvironmentCard';

function envFixture(overrides: Partial<RangeEnvironment> = {}): RangeEnvironment {
  return {
    instance: {
      id: 'env-1',
      eventId: 'event-1',
      teamId: 'team-1',
      provider: 'docker',
      kind: 'range',
      status: 'running',
      endpoint: 'range-1.example.com:8080',
      lastAccessedAt: null,
      createdAt: new Date().toISOString(),
    },
    template: { id: 'tpl-1', slug: 'web-range', name: 'Web Range', version: 2 },
    specSnapshot: null,
    objectives: [
      { id: 'o1', title: 'Deploy web', points: 50, completed: true },
      { id: 'o2', title: 'Secure DB', points: 30, completed: false },
    ],
    rangeScore: 50,
    ...overrides,
  };
}

function renderCard(
  props: Partial<React.ComponentProps<typeof RangeEnvironmentCard>> = {},
) {
  const onAction = props.onAction ?? vi.fn();
  const environment = props.environment ?? envFixture();
  render(
    <I18nProvider userLocale="ko">
      <RangeEnvironmentCard
        environment={environment}
        onAction={onAction}
        {...props}
      />
    </I18nProvider>,
  );
  return { environment, onAction };
}

describe('RangeEnvironmentCard', () => {
  it('이름/상태 배지/템플릿 라벨을 표시한다', () => {
    renderCard();
    expect(screen.getByText('Web Range')).toBeInTheDocument();
    expect(screen.getByTestId('range-env-status')).toHaveTextContent('실행 중');
    expect(screen.getByTestId('range-env-template')).toHaveTextContent(
      '템플릿: web-range (v2)',
    );
  });

  it('상태별 시맨틱 배지 — running=success, error=danger, stopped=muted', () => {
    const { rerender } = render(
      <I18nProvider userLocale="ko">
        <RangeEnvironmentCard
          environment={envFixture({
            instance: { ...envFixture().instance, status: 'running' },
          })}
          onAction={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(screen.getByTestId('range-env-status').className).toContain('text-success');

    rerender(
      <I18nProvider userLocale="ko">
        <RangeEnvironmentCard
          environment={envFixture({
            instance: { ...envFixture().instance, status: 'error' },
          })}
          onAction={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(screen.getByTestId('range-env-status').className).toContain('text-danger');

    rerender(
      <I18nProvider userLocale="ko">
        <RangeEnvironmentCard
          environment={envFixture({
            instance: { ...envFixture().instance, status: 'stopped' },
          })}
          onAction={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(screen.getByTestId('range-env-status').className).toContain('text-muted');
  });

  it('엔드포인트는 프로토콜 상대 href로 보정된다 (스킴 없음)', () => {
    renderCard();
    expect(screen.getByTestId('range-env-endpoint')).toHaveAttribute(
      'href',
      '//range-1.example.com:8080',
    );
  });

  it('endpointHref — 스킴 포함 URL은 그대로, 스킴 없으면 // 보정', () => {
    expect(endpointHref('https://a.b:1')).toBe('https://a.b:1');
    expect(endpointHref('http://a.b:1/x')).toBe('http://a.b:1/x');
    expect(endpointHref('a.b:1')).toBe('//a.b:1');
  });

  it('목표 체크리스트와 진행 메타(달성/점수)를 표시한다', () => {
    renderCard();
    expect(screen.getByTestId('range-env-objective-o1')).toHaveTextContent('Deploy web');
    expect(screen.getByTestId('range-env-objective-o2')).toHaveTextContent('Secure DB');
    const progress = screen.getByTestId('range-env-progress');
    expect(progress).toHaveAttribute('data-completed', '1');
    expect(progress).toHaveAttribute('data-total', '2');
    expect(progress).toHaveAttribute('data-score', '50');
    expect(progress).toHaveTextContent('목표 1/2 달성');
    expect(progress).toHaveTextContent('레인지 점수: 50');
  });

  it('라이프사이클 액션 6종을 렌더한다', () => {
    renderCard();
    for (const action of ['start', 'stop', 'reset', 'reset_latest', 'snapshot', 'destroy']) {
      expect(
        screen.getByTestId(`range-env-action-${action}`),
      ).toBeInTheDocument();
    }
  });

  it('파괴적 액션(파기)은 danger variant', () => {
    renderCard();
    expect(screen.getByTestId('range-env-action-destroy').className).toContain(
      'bg-danger',
    );
  });

  it('비파괴 액션 클릭 — onAction에 액션이 전달된다', () => {
    const { environment, onAction } = renderCard();
    fireEvent.click(screen.getByTestId('range-env-action-start'));
    expect(onAction).toHaveBeenCalledWith(environment, 'start');
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('파기 — 확인 Dialog 경유: 취소 시 호출 안 됨, 확인 시 destroy 전달', async () => {
    const { environment, onAction } = renderCard();
    fireEvent.click(screen.getByTestId('range-env-action-destroy'));
    // 확인 Dialog가 열리고 아직 onAction이 호출되지 않는다
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('환경을 파기할까요?')).toBeInTheDocument();
    expect(onAction).not.toHaveBeenCalled();

    // 취소 — Dialog가 닫히고 onAction 미호출
    fireEvent.click(within(dialog).getByRole('button', { name: '취소' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onAction).not.toHaveBeenCalled();

    // 다시 열어서 확인 — destroy 액션 전달
    fireEvent.click(screen.getByTestId('range-env-action-destroy'));
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(
      within(dialog2).getByRole('button', { name: '파기' }),
    );
    expect(onAction).toHaveBeenCalledWith(environment, 'destroy');
  });

  it('acting — 액션 버튼 비활성 + pending 라벨', () => {
    renderCard({ acting: true });
    const start = screen.getByTestId('range-env-action-start');
    expect(start).toBeDisabled();
    expect(start).toHaveTextContent('처리 중…');
  });

  it('canAct=false — 액션 버튼 미표시 (미로그인)', () => {
    renderCard({ canAct: false });
    expect(screen.queryByTestId('range-env-action-start')).toBeNull();
    expect(screen.queryByTestId('range-env-action-destroy')).toBeNull();
  });
});

