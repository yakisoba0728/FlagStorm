import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { RangeEnvironment } from '../api/rangesClient';
import { I18nProvider } from '../i18n';
import { RangeEnvironmentCard } from './RangeEnvironmentCard';

/**
 * range.* 리소스 키는 ko.ts/en.ts에 등록 완료 (공유 파일 와이어링됨).
 * 테스트는 원시 키 폴백 대신 실제 한국어 문구를 단정한다.
 */

/** 라이프사이클 액션 6종 — ko 라벨 (range.action* 키) */
const ACTION_LABEL: Record<string, string> = {
  start: '시작',
  stop: '정지',
  reset: '리셋',
  reset_latest: '최신 리셋',
  snapshot: '스냅샷',
  destroy: '파기',
};

function envFixture(overrides: Partial<RangeEnvironment> = {}): RangeEnvironment {
  return {
    instance: {
      id: 'env-1',
      eventId: 'event-1',
      teamId: 'team-1',
      provider: 'docker',
      kind: 'range',
      status: 'running',
      endpoint: 'env-1.flagstorm.localhost:32768',
      lastAccessedAt: null,
      createdAt: new Date().toISOString(),
    },
    template: { id: 'tpl-1', slug: 'web-range', name: 'Web Range', version: 2 },
    specSnapshot: null,
    objectives: [
      { id: 'obj-1', title: 'Deploy web', points: 50, completed: true },
      { id: 'obj-2', title: 'Add database', points: 80, completed: false },
    ],
    rangeScore: 130,
    ...overrides,
  };
}

function renderCard(env: RangeEnvironment, onAction = vi.fn(), canAct = true) {
  render(
    <I18nProvider userLocale="ko">
      <RangeEnvironmentCard environment={env} onAction={onAction} canAct={canAct} />
    </I18nProvider>,
  );
  return { onAction };
}

describe('RangeEnvironmentCard', () => {
  it('환경 카드 — 템플릿 이름 + 상태 배지 + 엔드포인트 링크', () => {
    renderCard(envFixture());
    expect(screen.getByTestId('range-env-env-1')).toBeInTheDocument();
    expect(screen.getByText('Web Range')).toBeInTheDocument();
    expect(screen.getByTestId('range-env-status')).toHaveTextContent('실행 중');
    expect(screen.getByTestId('range-env-endpoint')).toHaveAttribute(
      'href',
      '//env-1.flagstorm.localhost:32768',
    );
  });

  it('목표 체크리스트 — 완료/미완료 상태 + 진행 카운트 + 점수', () => {
    renderCard(envFixture());
    expect(screen.getByTestId('range-env-objective-obj-1')).toBeInTheDocument();
    expect(screen.getByTestId('range-env-objective-obj-2')).toBeInTheDocument();
    // 카운트/점수는 data 속성 + 보간된 문구로 단정 (키 등록 후 인터폴레이션 검증)
    const progress = screen.getByTestId('range-env-progress');
    expect(progress).toHaveAttribute('data-completed', '1');
    expect(progress).toHaveAttribute('data-total', '2');
    expect(progress).toHaveAttribute('data-score', '130');
    expect(progress).toHaveTextContent('목표 1/2 달성');
    expect(progress).toHaveTextContent('레인지 점수: 130');
  });

  it('라이프사이클 액션 6종 버튼 — aria-label + 클릭 시 onAction', () => {
    const { onAction } = renderCard(envFixture());
    const actions = ['start', 'stop', 'reset', 'reset_latest', 'snapshot', 'destroy'];
    for (const action of actions) {
      const button = screen.getByRole('button', {
        name: ACTION_LABEL[action]!,
      });
      expect(button).toBeInTheDocument();
    }
    fireEvent.click(screen.getByTestId('range-env-action-start'));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0]![1]).toBe('start');
  });

  it('정지 상태 환경 — 상태 배지 키', () => {
    renderCard(
      envFixture({
        instance: {
          id: 'env-2',
          eventId: 'event-1',
          teamId: 'team-1',
          provider: 'docker',
          kind: 'range',
          status: 'stopped',
          endpoint: null,
          lastAccessedAt: null,
          createdAt: new Date().toISOString(),
        },
      }),
    );
    expect(screen.getByTestId('range-env-status')).toHaveTextContent('정지됨');
  });

  it('목표 없음 — noObjectives 안내', () => {
    renderCard(envFixture({ objectives: [] }));
    expect(screen.getByText('목표가 없는 템플릿입니다')).toBeInTheDocument();
  });

  it('canAct=false — 액션 버튼 숨김 (미로그인)', () => {
    renderCard(envFixture(), vi.fn(), false);
    expect(screen.queryByTestId('range-env-action-start')).not.toBeInTheDocument();
  });

  it('진행 중(acting) — 버튼 비활성', () => {
    render(
      <I18nProvider userLocale="ko">
        <RangeEnvironmentCard
          environment={envFixture()}
          onAction={vi.fn()}
          acting
        />
      </I18nProvider>,
    );
    expect(screen.getByTestId('range-env-action-start')).toBeDisabled();
  });
});