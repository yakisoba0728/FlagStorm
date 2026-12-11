import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { CaptureHillResponse } from '../../api/hillsClient';
import { I18nProvider } from '../../i18n';
import { KingOfTheHillCaptureStatus } from './CaptureStatus';

function captureFixture(overrides: Partial<CaptureHillResponse> = {}): CaptureHillResponse {
  return {
    captured: true,
    reason: 'flag matched',
    hill: {
      id: 'hill-1',
      eventId: 'e1',
      name: 'Summit Hill',
      description: null,
      captureCondition: { type: 'flag_submit', challengeId: 'c1' },
      holdRatePerSec: 2,
      maxOwners: 1,
      config: {},
      status: 'active',
      createdAt: '2026-12-01T00:00:00Z',
    },
    state: {
      hillId: 'hill-1',
      ownerTeamId: 't1',
      heldSince: '2026-12-10T00:00:00Z',
      capturedCount: 1,
      updatedAt: '2026-12-10T00:00:00Z',
    },
    scoringEvents: [
      {
        id: 1,
        eventId: 'e1',
        teamId: 't1',
        type: 'KOTH_CAPTURE_BONUS',
        source: 'native',
        pointsDelta: 25,
        idempotencyKey: 'k1',
        subject: {},
        createdAt: '2026-12-10T00:00:00Z',
      },
    ],
    ...overrides,
  };
}

function renderStatus(props: Parameters<typeof KingOfTheHillCaptureStatus>[0]) {
  return render(
    <I18nProvider userLocale="ko">
      <KingOfTheHillCaptureStatus {...props} />
    </I18nProvider>,
  );
}

describe('koth/CaptureStatus', () => {
  it('로딩 중 — capturing 메시지 (status, polite)', () => {
    renderStatus({ result: null, loading: true });
    const status = screen.getByTestId('koth-capture-status');
    expect(status).toHaveTextContent('점령 확인 중…');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');
  });

  it('오류 — alert 역할 + 오류 메시지', () => {
    renderStatus({ result: null, error: '네트워크 오류' });
    const status = screen.getByTestId('koth-capture-status');
    expect(status).toHaveAttribute('role', 'alert');
    expect(status).toHaveTextContent('네트워크 오류');
  });

  it('결과 없음 — 아무것도 렌더하지 않음', () => {
    const { container } = renderStatus({ result: null });
    expect(container).toBeEmptyDOMElement();
  });

  it('캡처 성공 — 성공 메시지 + 포인트', () => {
    renderStatus({ result: captureFixture() });
    const status = screen.getByTestId('koth-capture-status');
    expect(status).toHaveTextContent('점령 성공! (flag matched)');
    expect(status).toHaveTextContent('+25점 획득');
    expect(status).toHaveAttribute('role', 'status');
  });

  it('캡처 실패 — 실패 메시지', () => {
    renderStatus({ result: captureFixture({ captured: false, reason: 'wrong flag' }) });
    const status = screen.getByTestId('koth-capture-status');
    expect(status).toHaveTextContent('점령 실패 (wrong flag)');
  });

  it('토큰 발급 — 만료 시각 표시', () => {
    renderStatus({
      result: captureFixture({
        token: {
          id: 'tok-1',
          teamId: 't1',
          issuedAt: '2026-12-10T00:00:00Z',
          expiresAt: '2026-12-10T01:00:00Z',
          bonus: 10,
        },
      }),
    });
    expect(screen.getByTestId('koth-capture-status')).toHaveTextContent(
      /캡처 토큰 발급/,
    );
  });
});