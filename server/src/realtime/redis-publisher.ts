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
 * (문서 §2의 `feed:{eventId}`와 다름 — Slug 기준 키로 통일).
 * 모든 publish는 fire-and-forget 안전: 에러를 삼키고 로그만 남긴다 (호출자에게 던지지 않음).
 *
 * 성능 H-3 — 리더보드 브로드캐스트 코얼레스: 같은 이벤트(+phaseId)의 연속
 * 발행은 창당(기본 500ms) 최대 1회로 수렴시킨다 (선두 즉시 + 트레일링 최신
 * 상태). 1000팀 스냅샷(~25KB)의 이벤트별 무코얼레스 브로드캐스트 egress를
 * 억제하면서 NFR-1 "리더보드 반영 <2초"를 충족한다. 피드/공지/인스턴스는
 * 코얼레스하지 않는다 (항목별 개별 의미 — 피드는 seq 순서 보존이 계약).
 */
import { randomUUID } from 'node:crypto';
import type { LeaderboardEntry } from '@flagstorm/shared';
import type { Redis } from 'ioredis';
import type { RealtimePublisher } from './types.js';

/** 피드 스트림 최대 Entries (FR-R2: 최근 이력만 유지) */
const FEED_STREAM_MAXLEN = 1000;

/** 리더보드 코얼레스 기본 창 (ms) — 성능 H-3 */
const DEFAULT_LEADERBOARD_WINDOW_MS = 500;

export type PublisherErrorHandler = (op: string, err: unknown) => void;

const defaultOnError: PublisherErrorHandler = (op, err) => {
  console.error(`[realtime] publish ${op} failed`, err);
};

export interface RedisPublisherOptions {
  /**
   * 리더보드 발행 코얼레스 창 (ms, 기본 500). 창 내 후속 발행은 코얼레스되어
   * 트레일링 플러시에서 1회 발행된다 (최신 상태 wins). 선두 발행은 즉시
   * 발행된다 — 호출측 await semantics 보존 (NFR-1 "리더보드 반영 <2초" 충족).
   */
  leaderboardWindowMs?: number;
}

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
  options: RedisPublisherOptions = {},
): RealtimePublisher {
  const leaderboardWindowMs = options.leaderboardWindowMs ?? DEFAULT_LEADERBOARD_WINDOW_MS;

  async function safe(op: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      onError(op, err);
    }
  }

  /** 리더보드 발행 1회 — seq 스탬프 포함 (성능 H-3 코얼레스의 실제 발행 단위) */
  async function publishLeaderboardMessage(payload: {
    eventSlug: string;
    entries: LeaderboardEntry[];
    phaseId?: string;
  }): Promise<void> {
    const { eventSlug, entries, phaseId } = payload;
    // WsLeaderboardMessage.seq (FR-R2 갭 충전 기준)를 발행 시점에 스탬프한다 (H-4).
    // 구독자 수만큼 반복되던 WS 계층의 시퀀스 GET을 발행측 1회로 대체한다.
    // 키 부재 = 피드 항목 없음 → 0 (WS 계층 currentFeedSeq와 동일 의미).
    // GET 실패는 발행을 막지 않는다 — seq 없는 메시지는 WS 폴백 리스너가 스탬프.
    let seq: number | undefined;
    try {
      const v = await redis.get(feedSeqKey(eventSlug));
      seq = v === null ? 0 : Number(v);
    } catch {
      /* seq 스탬프 실패는 무시 — 발행은 계속된다 */
    }
    await redis.publish(
      rtChannel(eventSlug, 'leaderboard'),
      JSON.stringify({
        type: 'leaderboard',
        eventSlug,
        ...(seq !== undefined ? { seq } : {}),
        entries,
        // phaseId: 페이즈별 리더보드 갱신 시에만 포함 (M4 §5.3 — 통합 발행은 생략)
        ...(phaseId !== undefined ? { phaseId } : {}),
      }),
    );
  }

  /** 코얼레스 슬롯 — eventSlug+phaseId 키별 최신 페이로드 (성능 H-3) */
  interface LbSlot {
    timer: ReturnType<typeof setTimeout> | null;
    pending: { eventSlug: string; entries: LeaderboardEntry[]; phaseId?: string } | null;
  }
  const lbSlots = new Map<string, LbSlot>();

  return {
    publishLeaderboard(eventSlug, entries, phaseId) {
      const key = `${eventSlug}::${phaseId ?? ''}`;
      let slot = lbSlots.get(key);
      if (!slot) {
        slot = { timer: null, pending: null };
        lbSlots.set(key, slot);
      }
      const payload = { eventSlug, entries, ...(phaseId !== undefined ? { phaseId } : {}) };
      if (slot.timer === null) {
        // 선두 엣지: 즉시 발행 + 트레일링 플러시 예약 (창당 최대 1회 추가 발행)
        slot.timer = setTimeout(() => {
          slot!.timer = null;
          const p = slot!.pending;
          slot!.pending = null;
          if (p) void safe('leaderboard', () => publishLeaderboardMessage(p));
        }, leaderboardWindowMs);
        // 우아한 종료에서 이벤트 루프를 잡지 않는다 (실시간 데이터는 다음
        // 발행/restoreFromLedger로 재생성 가능 — 손실 허용)
        slot.timer.unref();
        return safe('leaderboard', () => publishLeaderboardMessage(payload));
      }
      // 창 내 후속 발행: 코얼레스 — 트레일링 플러시에서 최신 상태만 발행.
      // fire-and-forget semantics: resolve는 즉시, 실제 발행은 트레일링.
      slot.pending = payload;
      return Promise.resolve();
    },

    publishFeedItem(eventSlug, item) {
      return safe('feed', async () => {
        // 시퀀스 번호는 Redis INCR로 부여 (단조 증가, FR-R2 갭 충전 기준)
        const seq = await redis.incr(feedSeqKey(eventSlug));
        const fullItem = { ...item, id: item.id ?? randomUUID(), seq };
        const itemJson = JSON.stringify(fullItem);
        // 이력 스트림(XADD, MAXLEN ~1000) + 라이브 브로드캐스트(PUBLISH)는 독립 —
        // 파이프라인으로 왕복 1회 (NFR-1: 피크 초당 100 제출)
        await redis
          .pipeline()
          .xadd(
            feedStreamKey(eventSlug),
            'MAXLEN',
            '~',
            FEED_STREAM_MAXLEN,
            '*',
            'seq',
            String(seq),
            'item',
            itemJson,
          )
          .publish(
            rtChannel(eventSlug, 'feed'),
            JSON.stringify({ type: 'feed', seq, eventSlug, item: fullItem }),
          )
          .exec();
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