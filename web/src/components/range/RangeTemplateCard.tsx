import type { RangeTemplate } from '../../api/rangesClient';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../ui/card';

export interface RangeTemplateCardProps {
  template: RangeTemplate;
  /** organizer 선택 — 편집 가능 배지 노출 */
  editable?: boolean;
}

/**
 * 레인지 템플릿 카드 (갤러리) — FR-C1: 토폴로지 요약 + 쿼터 + 버전.
 * 카드 자체는 정적(편집은 운영 도구에서), data-testid로 테스트 가능.
 */
export function RangeTemplateCard({
  template,
  editable = false,
}: RangeTemplateCardProps) {
  const { t } = useI18n();
  const nodes = template.topology;
  const objectives = template.objectives;
  const quotas = template.quotas;
  const hasQuotas = Boolean(
    quotas.cpu || quotas.memoryMb !== undefined || quotas.diskMb !== undefined,
  );

  return (
    <Card className="h-full" data-testid={`range-template-${template.id}`}>
      <CardHeader className="flex-row items-start justify-between gap-3 pb-3">
        <CardTitle className="text-base leading-snug">{template.name}</CardTitle>
        <Badge
          variant="muted"
          className="shrink-0"
          data-testid="range-template-version"
        >
          {t('range.versionLabel', { version: template.version })}
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 pt-0">
        {template.description && <CardDescription>{template.description}</CardDescription>}

        <div className="flex flex-wrap gap-1.5">
          <Badge variant="outline" data-testid="range-template-nodes">
            {t('range.nodeCount', { count: nodes.length })}
          </Badge>
          <Badge variant="outline" data-testid="range-template-objectives">
            {t('range.objectiveCount', { count: objectives.length })}
          </Badge>
          {editable && <Badge variant="accent">{t('range.editable')}</Badge>}
        </div>

        {nodes.length > 0 && (
          <ul className="flex list-none flex-col gap-1 p-0 text-sm text-fg">
            {nodes.map((node) => (
              <li key={node.name} data-testid={`range-template-node-${node.name}`}>
                <span className="font-medium">{node.name}</span>
                {node.image && <span className="text-muted"> — {node.image}</span>}
                {node.resources?.memoryMb ? (
                  <span className="text-muted"> ({node.resources.memoryMb} MB)</span>
                ) : quotas.memoryMb ? (
                  <span className="text-muted"> ({quotas.memoryMb} MB)</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {hasQuotas && (
          <div className="flex flex-wrap gap-1.5" data-testid="range-template-quotas">
            {quotas.cpu && (
              <Badge variant="muted">{t('range.quotaCpu', { cpu: quotas.cpu })}</Badge>
            )}
            {quotas.memoryMb !== undefined && (
              <Badge variant="muted">
                {t('range.quotaMemory', { mb: quotas.memoryMb })}
              </Badge>
            )}
            {quotas.diskMb !== undefined && (
              <Badge variant="muted">{t('range.quotaDisk', { mb: quotas.diskMb })}</Badge>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}