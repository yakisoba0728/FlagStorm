import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AdService } from '../api/servicesClient';
import { I18nProvider } from '../i18n';
import { AttackDefenseServiceCard } from './AttackDefenseServiceCard';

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
    weights: { attack: 2, defense: 1 },
    status: 'running',
    lastCheckAt: null,
    lastCheckOk: null,
    restartCount: 0,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function renderCard(
  props: Partial<React.ComponentProps<typeof AttackDefenseServiceCard>> = {},
) {
  const service = props.service ?? serviceFixture();
  render(
    <I18nProvider userLocale="ko">
      <AttackDefenseServiceCard
        service={service}
        canManage={props.canManage ?? true}
        {...props}
      />
    </I18nProvider>,
  );
  return { service };
}

describe('AttackDefenseServiceCard', () => {
  it('서비스 이름/상태/프로토콜:포트/가중치 표시', () => {
    renderCard();
    expect(screen.getByText('web-service')).toBeInTheDocument();
    expect(screen.getByText('실행 중')).toBeInTheDocument();
    expect(screen.getByText('http:8080')).toBeInTheDocument();
    expect(screen.getByText(/공격 가중치: 2/)).toBeInTheDocument();
    expect(screen.getByText(/방어 가중치: 1/)).toBeInTheDocument();
  });

  it('헬스 인디케이터 — lastCheckOk 기반 + aria-live (NFR-4 실시간 상태)', () => {
    const { rerender } = render(
      <I18nProvider userLocale="ko">
        <AttackDefenseServiceCard
          service={serviceFixture({ lastCheckOk: null })}
          canManage
        />
      </I18nProvider>,
    );
    let health = screen.getByText('미확인');
    expect(health).toHaveAttribute('aria-live', 'polite');

    rerender(
      <I18nProvider userLocale="ko">
        <AttackDefenseServiceCard
          service={serviceFixture({ lastCheckOk: true })}
          canManage
        />
      </I18nProvider>,
    );
    health = screen.getByText('정상');
    expect(health).toHaveAttribute('aria-live', 'polite');
  });

  it('관리 액션 3종 렌더 (canManage=true)', () => {
    renderCard();
    expect(screen.getByRole('button', { name: '재시작' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '삭제' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '공격' })).toBeInTheDocument();
  });

  it('canManage=false — 관리 액션 미표시 (관전 사용자)', () => {
    renderCard({ canManage: false });
    expect(screen.queryByRole('button', { name: '재시작' })).toBeNull();
    expect(screen.queryByRole('button', { name: '삭제' })).toBeNull();
    expect(screen.queryByRole('button', { name: '공격' })).toBeNull();
  });

  it('actionsDisabled — 관리 버튼 비활성 (이벤트 종료 상태 반사)', () => {
    renderCard({ actionsDisabled: true });
    expect(screen.getByRole('button', { name: '재시작' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '삭제' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '공격' })).toBeDisabled();
  });

  it('busy — 관리 버튼 비활성 (요청 진행 중)', () => {
    renderCard({ busy: true });
    expect(screen.getByRole('button', { name: '재시작' })).toBeDisabled();
  });
});