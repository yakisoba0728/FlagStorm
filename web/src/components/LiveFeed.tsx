import type { WsFeedItem } from '@flagstorm/shared';
import { type TranslateFn, useI18n } from '../i18n';

/** 피드 항목을 로케일 문자열로 포맷 (관전 화면 — item 필드 기반 i18n 렌더링) */
export function formatFeedItem(item: WsFeedItem, t: TranslateFn): string {
  if (item.kind === 'system') {
    return item.text ? t('feed.system', { text: item.text }) : t('feed.system', { text: '' });
  }
  const params = {
    team: item.teamSlug ?? '—',
    challenge: item.challengeSlug ?? '—',
    points: item.points ?? 0,
  };
  const key = `feed.${item.kind}`;
  const translated = t(key, params);
  // 리소스에 키가 없으면 t가 키를 그대로 반환 — 서버 원문으로 폴백
  return translated === key ? item.text || key : translated;
}

export interface LiveFeedProps {
  items: WsFeedItem[];
  emptyLabel?: string;
}

/**
 * 실시간 피드 (NFR-4 aria-live): 새 항목이 스크린리더에 polite하게announce됨.
 * 최대 100개 유지(역순: 최신이 아래), 관전 화면에서 사용.
 */
export function LiveFeed({ items, emptyLabel }: LiveFeedProps) {
  const { t } = useI18n();

  return (
    <ul className="live-feed" aria-live="polite" aria-relevant="additions" data-testid="live-feed">
      {items.length === 0 ? (
        <li className="empty-state">{emptyLabel ?? t('watch.feedEmpty')}</li>
      ) : (
        items.map((item, index) => (
          <li key={item.id ?? `feed-${index}`}>{formatFeedItem(item, t)}</li>
        ))
      )}
    </ul>
  );
}