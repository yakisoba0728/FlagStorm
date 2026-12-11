import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RangeTemplate } from '../../api/rangesClient';
import { I18nProvider } from '../../i18n';
import { RangeTemplateCard } from './RangeTemplateCard';

function templateFixture(overrides: Partial<RangeTemplate> = {}): RangeTemplate {
  return {
    id: 'tpl-1',
    eventId: 'event-1',
    slug: 'web-range',
    name: 'Web Range',
    description: '기본 웹 토폴로지',
    version: 2,
    topology: [
      {
        name: 'web',
        image: 'nginx:alpine',
        ports: [{ internal: 80, protocol: 'http' }],
        healthcheck: { type: 'http', path: '/' },
      },
      { name: 'db', image: 'postgres:16' },
    ],
    quotas: { cpu: '1', memoryMb: 512, diskMb: 1024 },
    objectives: [
      { id: 'o1', title: 'Deploy web', points: 50, check: { type: 'health' } },
    ],
    status: 'published',
    createdBy: 'u1',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function renderCard(
  props: Partial<React.ComponentProps<typeof RangeTemplateCard>> = {},
) {
  const template = props.template ?? templateFixture();
  render(
    <I18nProvider userLocale="ko">
      <RangeTemplateCard
        template={template}
        editable={props.editable ?? false}
      />
    </I18nProvider>,
  );
  return { template };
}

describe('RangeTemplateCard', () => {
  it('이름/버전/설명을 표시한다', () => {
    renderCard();
    expect(screen.getByText('Web Range')).toBeInTheDocument();
    expect(screen.getByTestId('range-template-version')).toHaveTextContent('v2');
    expect(screen.getByText('기본 웹 토폴로지')).toBeInTheDocument();
  });

  it('노드/목표 개수 배지와 노드 목록을 표시한다', () => {
    renderCard();
    expect(screen.getByTestId('range-template-nodes')).toHaveTextContent('노드 2개');
    expect(screen.getByTestId('range-template-objectives')).toHaveTextContent(
      '목표 1개',
    );
    expect(screen.getByTestId('range-template-node-web')).toHaveTextContent(
      'web — nginx:alpine',
    );
    expect(screen.getByTestId('range-template-node-db')).toBeInTheDocument();
  });

  it('쿼터 메타(CPU/메모리/디스크)를 표시한다', () => {
    renderCard();
    const quotas = screen.getByTestId('range-template-quotas');
    expect(quotas).toHaveTextContent('CPU 1코어');
    expect(quotas).toHaveTextContent('메모리 512MB');
    expect(quotas).toHaveTextContent('디스크 1024MB');
  });

  it('쿼터가 없으면 쿼터 행을 표시하지 않는다', () => {
    renderCard({ template: templateFixture({ quotas: {} }) });
    expect(screen.queryByTestId('range-template-quotas')).toBeNull();
  });

  it('editable — "수정 가능" 배지 노출 (organizer)', () => {
    renderCard({ editable: true });
    expect(screen.getByText('수정 가능')).toBeInTheDocument();
  });

  it('editable=false — "수정 가능" 배지 미표시', () => {
    renderCard({ editable: false });
    expect(screen.queryByText('수정 가능')).toBeNull();
  });
});