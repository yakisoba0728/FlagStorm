import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { HillState } from '@flagstorm/shared';
import type { HillWithState } from '../../api/hillsClient';
import { I18nProvider } from '../../i18n';
import { KingOfTheHillCard, formatHoldDuration } from './HillCard';

function hillFixture(overrides: Partial<HillWithState> = {}): HillWithState {
  const state: HillState = {
    hillId: 'hill-1',
    ownerTeamId: null,
    heldSince: null,
    capturedCount: 0,
    updatedAt: new Date().toISOString(),
  };
  return {
    id: 'hill-1',
    eventId: 'event-1',
    name: 'Summit Hill',
    description: 'The main hill',
    captureCondition: { type: 'flag_submit', challengeId: 'challenge-1' },
    holdRatePerSec: 2,
    maxOwners: 1,
    config: {},
    status: 'active',
    createdAt: new Date().toISOString(),
    state,
    ownerTeam: null,
    ...overrides,
  };
}

function renderCard(hill: HillWithState, onCapture = vi.fn(), canCapture = true) {
  render(
    <I18nProvider userLocale="ko">
      <KingOfTheHillCard hill={hill} onCapture={onCapture} canCapture={canCapture} />
    </I18nProvider>,
  );
  return { onCapture };
}

describe('koth/HillCard', () => {
  it('미점령 언덕 — 이름/미점령 라벨/캡처 카운트 표시', () => {
    renderCard(hillFixture());
    expect(screen.getByTestId('koth-hill-hill-1')).toBeInTheDocument();
    expect(screen.getByText('Summit Hill')).toBeInTheDocument();
    expect(screen.getByTestId('koth-hill-owner')).toHaveTextContent('미점령');
    expect(screen.getByTestId('koth-hill-captured')).toHaveTextContent('0');
  });

  it('점령 언덕 — 소유 팀 이름 + 점령 중 배지 + 홀딩 타이머', () => {
    renderCard(
      hillFixture({
        state: {
          hillId: 'hill-1',
          ownerTeamId: 'team-1',
          heldSince: new Date(Date.now() - 90_000).toISOString(),
          capturedCount: 3,
          updatedAt: new Date().toISOString(),
        },
        ownerTeam: { id: 'team-1', slug: 'alpha', name: 'Alpha Team' },
      }),
    );
    expect(screen.getByTestId('koth-hill-owner')).toHaveTextContent('Alpha Team');
    expect(screen.getByText('점령 중')).toBeInTheDocument();
    expect(screen.getByTestId('koth-hill-timer')).toHaveTextContent('1m 30s');
    expect(screen.getByTestId('koth-hill-captured')).toHaveTextContent('3');
  });

  it('flag_submit 조건 — 플래그 입력 + 캡처 버튼', () => {
    renderCard(hillFixture());
    expect(screen.getByPlaceholderText('플래그를 입력하세요')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '언덕 점령' })).toBeInTheDocument();
  });

  it('플래그 입력 — 전용 접근성 이름 (버튼 라벨 재사용 아님)', () => {
    renderCard(hillFixture());
    expect(screen.getByLabelText('캡처 플래그')).toBeInTheDocument();
    expect(screen.queryByLabelText('언덕 점령')).toBeNull();
  });

  it('소유권/홀딩 타이머 — aria-live 실시간 상태 (NFR-4)', () => {
    renderCard(
      hillFixture({
        state: {
          hillId: 'hill-1',
          ownerTeamId: 'team-1',
          heldSince: new Date(Date.now() - 30_000).toISOString(),
          capturedCount: 1,
          updatedAt: new Date().toISOString(),
        },
        ownerTeam: { id: 'team-1', slug: 'alpha', name: 'Alpha Team' },
      }),
    );
    // 소유권 변경(드문 이벤트)만 live 영역으로 알림
    expect(screen.getByTestId('koth-hill-owner')).toHaveAttribute('aria-live', 'polite');
    // 홀딩 타이머는 1초 주기 갱신 — 초 단위 aria-live는 스크린리더 발표를
    // 과잉 점유하므로 live에서 제외 (값은 정적으로 접근 가능)
    expect(screen.getByTestId('koth-hill-timer')).not.toHaveAttribute('aria-live');
  });

  it('actionsDisabled — 캡처 입력/버튼 비활성 (이벤트 종료 상태 반사)', () => {
    render(
      <I18nProvider userLocale="ko">
        <KingOfTheHillCard hill={hillFixture()} onCapture={vi.fn()} actionsDisabled />
      </I18nProvider>,
    );
    expect(screen.getByLabelText('캡처 플래그')).toBeDisabled();
    expect(screen.getByRole('button', { name: '언덕 점령' })).toBeDisabled();
  });

  it('service_healthy 조건 — 캡처 검사 버튼 (플래그 입력 없음)', () => {
    renderCard(
      hillFixture({
        captureCondition: { type: 'service_healthy', serviceId: 'svc-1' },
      }),
    );
    expect(screen.getByRole('button', { name: '상태 검사' })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('플래그를 입력하세요')).toBeNull();
  });

  it('캡처 제출 — onCapture(hill, flag) 호출', () => {
    const hill = hillFixture();
    const { onCapture } = renderCard(hill);
    fireEvent.change(screen.getByPlaceholderText('플래그를 입력하세요'), {
      target: { value: 'FLAG{test}' },
    });
    fireEvent.click(screen.getByRole('button', { name: '언덕 점령' }));
    expect(onCapture).toHaveBeenCalledWith(hill, 'FLAG{test}');
  });

  it('빈 플래그 — 캡처 미호출', () => {
    const { onCapture } = renderCard(hillFixture());
    fireEvent.click(screen.getByRole('button', { name: '언덕 점령' }));
    expect(onCapture).not.toHaveBeenCalled();
  });

  it('canCapture=false — 캡처 액션 없음', () => {
    renderCard(hillFixture(), vi.fn(), false);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByPlaceholderText('플래그를 입력하세요')).toBeNull();
  });

  it('retired 언덕 — 캡처 액션 없음 + 은퇴 배지', () => {
    renderCard(hillFixture({ status: 'retired' }));
    expect(screen.getByText('은퇴함')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('로테이션 활성화 — 다음 전환(예약) 정보 표시', () => {
    renderCard(
      hillFixture({
        config: { rotation: { enabled: true, intervalMin: 30 } },
      }),
    );
    expect(screen.getByText('다음 전환')).toBeInTheDocument();
    expect(screen.getByTestId('koth-hill-next-transition')).toHaveTextContent(
      '약 30분 후 로테이션',
    );
  });

  it('로테이션 미설정 — 다음 전환 행 없음', () => {
    renderCard(hillFixture());
    expect(screen.queryByText('다음 전환')).toBeNull();
  });
});

describe('formatHoldDuration', () => {
  it('초/분/시간 축약', () => {
    expect(formatHoldDuration(45_000)).toBe('45s');
    expect(formatHoldDuration(90_000)).toBe('1m 30s');
    expect(formatHoldDuration(3_900_000)).toBe('1h 5m');
    expect(formatHoldDuration(-5_000)).toBe('0s');
  });
});