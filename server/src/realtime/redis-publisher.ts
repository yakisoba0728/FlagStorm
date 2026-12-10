/**
 * Redis 퍼블리셔 — 실시간 브로드캐스트 발행 (조사 03 §5: Redis pub/sub → WebSocket fan-out).
 *
 * Redis 키 설계 (docs/03-data-model.md §2 변형):
 * - `rt:{eventSlug}:leaderboard`  리더보드 스냅샷 브로드캐스트
 * - `rt:{eventSlug}:feed`         피드 항목 브로드캐스트
 * - `rt:{eventSlug}:announcement` 공지 브로드캐스트
 * - `rt:{eventSlug}:instance`     인스턴스 상태 브로드캐스트
 * - `seq:{eventSlug}:feed`        피드 시퀀스 카운터 (FR-R2 갭 충전)
 * - `feed:{eventSlug}`            피드 스트림 (MAXLEN ~1000, 최근 이력 재생용)
 *
 * 주의: RealtimePublisher 계약은 eventSlug만 받으므로 Redis 키는 slug 기준이다
 * (문서 §2의 `feed:{eventId}`와 다름 —Slug 기준 키로 통일).
 * 모든 publish는 fire-and-forget 안전: 에러를 삼키고 로그만 남긴다 (호출자에게 던지지 않음).
 */
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { RealtimePublisher } from './types.js';

/** 피드 스트림 최대 Entries (FR-R2: 최근 이력만 유지) */
const FEED_STREAM_MAXLEN = 1000;

export type PublisherErrorHandler = (op: string, err: unknown) => void;

const defaultOnError: PublisherErrorHandler = (op, err) => {
  console.error(`[realtime] publish ${op} failed`, err);
};

/** Redis 채널 이름 (WS fan-out 계층과 공유) */
export function rtChannel(eventSlug: string, kind: 'leaderboard' | 'feed' | 'announcement' | 'instance'): string {
  return `rt:${eventSlug}:${kind}`;
}

/** 피드 시퀀스 카운터 키 */
export function feedSeqKey(eventSlug: string): string {
  return `seq:${eventSlug}:feed`;
}

/** 피드 스트림 키 */
export function feedStreamKey(eventSlug: string): string {
  return `feed:${eventSlug}`;
}

export function createRedisPublisher(
  redis: Redis,
  onError: PublisherErrorHandler = defaultOnError,
): RealtimePublisher {
  async function safe(op: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      onError(op, err);
    }
  }

  return {
    publishLeaderboard(eventSlug, entries, phaseId) {
      return safe('leaderboard', () =>
        redis.publish(
          rtChannel(eventSlug, 'leaderboard'),
          // phaseId: 페이즈별 리더보드 갱신 시에만 포함 (M4 §5.3 — 통합 발행은 생략)
          JSON.stringify({
            type: 'leaderboard',
            eventSlug,
            entries,
            ...(phaseId !== undefined ? { phaseId } : {}),
          }),
        ).then(() => undefined),
      );
    },

    publishFeedItem(eventSlug, item) {
      return safe('feed', async () => {
        // 시퀀스 번호는 Redis INCR로 부여 (단조 증가, FR-R2 갭 충전 기준)
        const seq = await redis.incr(feedSeqKey(eventSlug));
        const fullItem = { ...item, id: item.id ?? randomUUID(), seq };
        // 이력 스트림: 최근 1000개 유지
        await redis.xadd(
          feedStreamKey(eventSlug),
          'MAXLEN',
          '~',
          FEED_STREAM_MAXLEN,
          '*',
          'seq',
          String(seq),
          'item',
          JSON.stringify(fullItem),
        );
        // 라이브 브로드캐스트
        await redis.publish(
          rtChannel(eventSlug, 'feed'),
          JSON.stringify({ type: 'feed', seq, eventSlug, item: fullItem }),
        );
      });
    },

    publishAnnouncement(eventSlug, announcement) {
      return safe('announcement', () =>
        redis.publish(
          rtChannel(eventSlug, 'announcement'),
          JSON.stringify({ type: 'announcement', eventSlug, announcement }),
        ).then(() => undefined),
      );
    },

    publishInstanceUpdate(eventSlug, teamSlug, instance) {
      return safe('instance', () =>
        redis.publish(
          rtChannel(eventSlug, 'instance'),
          JSON.stringify({ type: 'instance', eventSlug, teamSlug, instance }),
        ).then(() => undefined),
      );
    },
  };
}