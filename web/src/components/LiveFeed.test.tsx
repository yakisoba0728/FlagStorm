import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { WsFeedItem } from '@flagstorm/shared';
import { I18nProvider, createTranslator } from '../i18n';
import { ko } from '../i18n/ko';
import { LiveFeed, formatFeedItem } from './LiveFeed';

const ITEM: WsFeedItem = {
  id: 'f1',
  at: '2026-12-10T00:00:00Z',
  kind: 'flag_solved',
  text: 'Red Team solved easy-pwn',
  teamSlug: 'red',
  challengeSlug: 'easy-pwn',
  points: 100,
};

function renderFeed(items: WsFeedItem[]) {
  render(
    <I18nProvider userLocale="ko">
      <LiveFeed items={items} />
    </I18nProvider>,
  );
}

describe('LiveFeed', () => {
  it('aria-live 영역에 피드 항목을 로케일 문자열로 렌더한다', () => {
    renderFeed([ITEM]);
    const list = screen.getByTestId('live-feed');
    expect(list).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByText('red 팀이 easy-pwn 문제를 해결했습니다 (+100점)')).toBeInTheDocument();
  });

  it('빈 피드는 안내 메시지를 표시한다', () => {
    renderFeed([]);
    expect(screen.getByText('아직 피드 항목이 없습니다')).toBeInTheDocument();
  });

  it('선택 필드가 없는 항목도 플레이스홀더로 렌더한다', () => {
    renderFeed([{ ...ITEM, teamSlug: undefined, challengeSlug: undefined, points: undefined }]);
    // 누락 필드는 '—'/0 플레이스홀더로 포맷되어 항목이 렌더된다
    expect(screen.getByTestId('live-feed')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').length).toBeGreaterThan(0);
  });
});

describe('formatFeedItem', () => {
  const tKo = createTranslator(ko);

  it('flag_solved 항목을 로케일 포맷으로 변환', () => {
    expect(
      formatFeedItem(
        { ...ITEM, kind: 'flag_solved', teamSlug: 'blue', challengeSlug: 'warmup', points: 50 },
        tKo,
      ),
    ).toBe('blue 팀이 warmup 문제를 해결했습니다 (+50점)');
  });

  it('hint 항목은 감점 문구를 사용', () => {
    expect(
      formatFeedItem(
        { ...ITEM, kind: 'hint', teamSlug: 'green', points: 20 },
        tKo,
      ),
    ).toBe('green 팀이 힌트를 구매했습니다 (−20점)');
  });

  it('system 항목은 서버 원문을 사용', () => {
    expect(
      formatFeedItem({ ...ITEM, kind: 'system', text: '이벤트가 시작되었습니다' }, tKo),
    ).toBe('이벤트가 시작되었습니다');
  });
});