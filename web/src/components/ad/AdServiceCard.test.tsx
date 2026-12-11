import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AdService } from '../../api/servicesClient';
import { I18nProvider } from '../../i18n';
import { AdServiceCard } from './AdServiceCard';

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
  props: Partial<React.ComponentProps<typeof AdServiceCard>> = {},
) {
  const service = props.service ?? serviceFixture();
  render(
    <I18nProvider userLocale="ko">
      <AdServiceCard
        service={service}
        canManage={props.canManage ?? true}
        {...props}
      />
    </I18nProvider>,
  );
  return { service };
}

describe('AdServiceCard', () => {
  it('서비스 이름/상태/프로토콜:포트/가중치를 표시한다', () => {
    renderCard();
    expect(screen.getByText('web-service')).toBeInTheDocument();
    expect(screen.getByText('실행 중')).toBeInTheDocument();
    expect(screen.getByText('http:8080')).toBeInTheDocument();
    expect(screen.getByText(/공격 가중치: 2/)).toBeInTheDocument();
    expect(screen.getByText(/방어 가중치: 1/)).toBeInTheDocument();
  });

  it('상태별 시맨틱 배지 — running=success, unhealthy=danger, stopped=muted', () => {
    const { rerender } = render(
      <I18nProvider userLocale="ko">
        <AdServiceCard service={serviceFixture({ status: 'running' })} canManage />
      </I18nProvider>,
    );
    expect(screen.getByText('실행 중').className).toContain('text-success');

    rerender(
      <I18nProvider userLocale="ko">
        <AdServiceCard service={serviceFixture({ status: 'unhealthy' })} canManage />
      </I18nProvider>,
    );
    expect(screen.getByText('비정상').className).toContain('text-danger');

    rerender(
      <I18nProvider userLocale="ko">
        <AdServiceCard service={serviceFixture({ status: 'stopped' })} canManage />
      </I18nProvider>,
    );
    expect(screen.getByText('정지됨').className).toContain('text-muted');
  });

  it('헬스 인디케이터 — lastCheckOk 기반 + aria-live (NFR-4 실시간 상태)', () => {
    const { rerender } = render(
      <I18nProvider userLocale="ko">
        <AdServiceCard service={serviceFixture({ lastCheckOk: null })} canManage />
      </I18nProvider>,
    );
    let health = screen.getByText('미확인');
    expect(health).toHaveAttribute('aria-live', 'polite');

    rerender(
      <I18nProvider userLocale="ko">
        <AdServiceCard service={serviceFixture({ lastCheckOk: true })} canManage />
      </I18nProvider>,
    );
    health = screen.getByText('정상');
    expect(health).toHaveAttribute('aria-live', 'polite');
  });

  it('관리 액션 3종 렌더 (canManage=true)', () => {
    renderCard();
    expect(screen.getByRole('button', { name: '공격' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '재시작' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '삭제' })).toBeInTheDocument();
  });

  it('삭제 버튼은 파괴적 액션 — danger variant', () => {
    renderCard();
    expect(screen.getByRole('button', { name: '삭제' }).className).toContain(
      'bg-danger',
    );
  });

  it('canManage=false — 관리 액션 미표시 (관전 사용자)', () => {
    renderCard({ canManage: false });
    expect(screen.queryByRole('button', { name: '공격' })).toBeNull();
    expect(screen.queryByRole('button', { name: '재시작' })).toBeNull();
    expect(screen.queryByRole('button', { name: '삭제' })).toBeNull();
  });

  it('actionsDisabled — 관리 버튼 비활성 (이벤트 종료 상태 반사)', () => {
    renderCard({ actionsDisabled: true });
    expect(screen.getByRole('button', { name: '공격' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '재시작' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '삭제' })).toBeDisabled();
  });

  it('busy — 관리 버튼 비활성 (요청 진행 중)', () => {
    renderCard({ busy: true });
    expect(screen.getByRole('button', { name: '재시작' })).toBeDisabled();
  });

  it('관리 액션 클릭 시 콜백에 서비스가 전달된다', () => {
    const onAttack = vi.fn();
    const onRestart = vi.fn();
    const onDelete = vi.fn();
    const { service } = renderCard({ onAttack, onRestart, onDelete });
    screen.getByRole('button', { name: '공격' }).click();
    screen.getByRole('button', { name: '재시작' }).click();
    screen.getByRole('button', { name: '삭제' }).click();
    expect(onAttack).toHaveBeenCalledWith(service);
    expect(onRestart).toHaveBeenCalledWith(service);
    expect(onDelete).toHaveBeenCalledWith(service);
  });
});