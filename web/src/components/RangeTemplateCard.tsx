import type { RangeTemplate } from '../api/rangesClient';
import { useI18n } from '../i18n';

export interface RangeTemplateCardProps {
  template: RangeTemplate;
  /** organizer 선택 — 편집 가능 배지 노출 */
  editable?: boolean;
}

/**
 * 레인지 템플릿 카드 (갤러리) — FR-C1: 토폴로지 요약 + 쿼터 + 버전.
 * 키보드 접근: 카드 자체는 정적(편집은 AdminPage/폼에서), data-testid로
 * 테스트 가능.
 */
export function RangeTemplateCard({ template, editable = false }: RangeTemplateCardProps) {
  const { t } = useI18n();
  const nodes = template.topology;
  const objectives = template.objectives;

  return (
    <article className="challenge-card" data-testid={`range-template-${template.id}`}>
      <div className="modal-header" style={{ marginBottom: '0.25rem' }}>
        <h3 className="challenge-title" style={{ margin: 0 }}>
          {template.name}
        </h3>
        <span className="badge" data-testid="range-template-version">
          {t('range.versionLabel', { version: template.version })}
        </span>
      </div>

      {template.description && <p className="challenge-meta">{template.description}</p>}

      <p className="challenge-meta">
        <span className="chip" data-testid="range-template-nodes">
          {t('range.nodeCount', { count: nodes.length })}
        </span>
        <span className="chip" style={{ marginLeft: '0.25rem' }} data-testid="range-template-objectives">
          {t('range.objectiveCount', { count: objectives.length })}
        </span>
        {editable && (
          <span className="chip" style={{ marginLeft: '0.25rem' }}>
            {t('range.editable')}
          </span>
        )}
      </p>

      {nodes.length > 0 && (
        <ul className="challenge-meta" style={{ margin: '0.5rem 0', listStyle: 'none', padding: 0 }}>
          {nodes.map((node) => (
            <li key={node.name} data-testid={`range-template-node-${node.name}`}>
              <strong>{node.name}</strong>
              {node.image ? ` — ${node.image}` : ''}
              {node.resources?.memoryMb
                ? ` (${node.resources.memoryMb} MB)`
                : template.quotas.memoryMb
                  ? ` (${template.quotas.memoryMb} MB)`
                  : ''}
            </li>
          ))}
        </ul>
      )}

      {(template.quotas.cpu || template.quotas.memoryMb || template.quotas.diskMb) && (
        <p className="challenge-meta" data-testid="range-template-quotas">
          {template.quotas.cpu && (
            <span className="chip">{t('range.quotaCpu', { cpu: template.quotas.cpu })}</span>
          )}
          {template.quotas.memoryMb !== undefined && (
            <span className="chip" style={{ marginLeft: '0.25rem' }}>
              {t('range.quotaMemory', { mb: template.quotas.memoryMb })}
            </span>
          )}
          {template.quotas.diskMb !== undefined && (
            <span className="chip" style={{ marginLeft: '0.25rem' }}>
              {t('range.quotaDisk', { mb: template.quotas.diskMb })}
            </span>
          )}
        </p>
      )}
    </article>
  );
}