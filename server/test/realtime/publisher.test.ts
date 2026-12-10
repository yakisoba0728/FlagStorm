/**
 * 통합 테스트 — Redis 퍼블리셔 왕복 (실제 Docker Redis, 호스트 포트 6382).
 * 인프라가 없으면 스위트 전체가 skip된다.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { createRedisPublisher, feedStreamKey, rtChannel } from '../../src/realtime/redis-publisher.js';
import { isRedisUp, makeTestRedis, uniqueSlug, waitFor } from './infra.js';

const redisUp = await isRedisUp();

describe.skipIf(!redisUp)('redis-publisher (integration)', () => {
  let redis: Redis;
  let sub: Redis;
  let errors: Array<{ op: string; err: unknown }>;

  beforeAll(async () => {
    redis = makeTestRedis();
    sub = makeTestRedis();
    errors = [];
    await redis.connect();
    await sub.connect();
  });

  afterAll(async () => {
    redis?.disconnect();
    sub?.disconnect();
  });

  /**
   * 채널 구독(서버 ack 대기) 후 다음 메시지를 기다린다.
   * ack 대기 없이 publish하면 SUBSCRIBE/PUBLISH 경합으로 메시지가 유실될 수 있다.
   *
   * 주의: 객체로 감싸 반환한다 — Promise를 직접 반환하면 async 함수의
   * thenable 채택(flattening) 때문에 호출자의 await가 메시지 도착 전까지
   * 해석되지 않아 publish가 실행되지 않는다.
   */
  async function subscribeAndWait(
    channel: string,
    timeoutMs = 3000,
  ): Promise<{ received: Promise<Record<string, unknown>> }> {
    const received = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting ${channel}`)), timeoutMs);
      const handler = (_ch: string, message: string) => {
        if (_ch !== channel) return;
        clearTimeout(timer);
        sub.off('message', handler);
        try {
          resolve(JSON.parse(message) as Record<string, unknown>);
        } catch (err) {
          reject(err);
        }
      };
      sub.on('message', handler);
    });
    await sub.subscribe(channel); // 서버 ack까지 대기 — 이후 도착하는 메시지는 반드시 전달됨
    return { received };
  }

  it('publishLeaderboard: rt:{slug}:leaderboard 채널로 JSON 왕복', async () => {
    const slug = uniqueSlug('pub-lb');
    const pub = createRedisPublisher(redis, (op, err) => errors.push({ op, err }));
    const entries = [
      {
        rank: 1,
        teamId: '11111111-1111-4111-8111-111111111111',
        teamSlug: 'alpha',
        teamName: 'Alpha',
        total: 300,
        breakdown: { jeopardy: 300, attack: 0, defense: 0, koth: 0, bonus: 0, penalty: 0 },
      },
    ];
    const { received } = await subscribeAndWait(rtChannel(slug, 'leaderboard'));
    await pub.publishLeaderboard(slug, entries);
    const msg = await received;
    expect(msg.type).toBe('leaderboard');
    expect(msg.eventSlug).toBe(slug);
    expect(msg.entries).toEqual(entries);
    // 발행측 seq 스탬프 (FR-R2) — 피드 없음 → 0
    expect(msg.seq).toBe(0);
    expect(errors).toHaveLength(0);
  });

  it('publishLeaderboard 코얼레스 (성능 H-3): 창 내 연속 발행은 선두 즉시 + 트레일링 1회로 수렴', async () => {
    const slug = uniqueSlug('pub-coal');
    const localErrors: Array<{ op: string; err: unknown }> = [];
    const pub = createRedisPublisher(redis, (op, err) => localErrors.push({ op, err }), {
      leaderboardWindowMs: 300,
    });
    const channel = rtChannel(slug, 'leaderboard');
    const msgs: Array<Record<string, unknown>> = [];
    const handler = (_ch: string, m: string) => {
      msgs.push(JSON.parse(m) as Record<string, unknown>);
    };
    sub.on('message', handler);
    await sub.subscribe(channel); // 서버 ack까지 — 이후 발행은 반드시 전달됨
    try {
      const e1 = {
        rank: 1,
        teamId: '11111111-1111-4111-8111-111111111111',
        teamSlug: 'alpha',
        teamName: 'Alpha',
        total: 100,
        breakdown: { jeopardy: 100, attack: 0, defense: 0, koth: 0, bonus: 0, penalty: 0 },
      };
      // 선두 발행(즉시) + 창 내 2건(코얼레스 — 트레일링에서 최신 1회만)
      await pub.publishLeaderboard(slug, [e1]);
      await pub.publishLeaderboard(slug, [{ ...e1, total: 200 }]);
      await pub.publishLeaderboard(slug, [{ ...e1, total: 300 }]);
      // 트레일링 플러시 대기 (창 300ms + 마진)
      await waitFor(() => msgs.length, (n) => n >= 2, 3000);
      expect(msgs).toHaveLength(2); // 3회 호출 → 선두 1 + 트레일링 1로 수렴
      expect((msgs[0]!.entries as Array<{ total: number }>)[0]!.total).toBe(100);
      expect((msgs[1]!.entries as Array<{ total: number }>)[0]!.total).toBe(300); // 최신 상태 wins
      // phaseId가 다르면 별도 슬롯 — 통합/페이즈 발행이 서로 코얼레스되지 않음
      await pub.publishLeaderboard(slug, [e1], 'phase-1');
      await waitFor(() => msgs.length, (n) => n >= 3, 3000);
      expect(msgs[2]!.phaseId).toBe('phase-1');
    } finally {
      sub.off('message', handler);
      await sub.unsubscribe(channel);
    }
    expect(localErrors).toHaveLength(0);
  });

  it('publishFeedItem: seq 단조 증가 + id 자동 생성 + 스트림 기록', async () => {
    const slug = uniqueSlug('pub-feed');
    const pub = createRedisPublisher(redis, (op, err) => errors.push({ op, err }));
    const { received } = await subscribeAndWait(rtChannel(slug, 'feed'));
    await pub.publishFeedItem(slug, {
      at: new Date().toISOString(),
      kind: 'flag_solved',
      text: 'alpha solved easy-pwning',
      teamSlug: 'alpha',
      challengeSlug: 'easy-pwning',
      points: 100,
    });
    const msg = await received;
    expect(msg.type).toBe('feed');
    expect(msg.eventSlug).toBe(slug);
    expect(msg.seq).toBe(1);
    const item = msg.item as Record<string, unknown>;
    expect(item.id).toBeTruthy();
    expect(typeof item.id).toBe('string');
    expect(item.text).toBe('alpha solved easy-pwning');
    expect(item.seq).toBe(1);

    // 두 번째 항목: seq 2, 명시적 id는 유지
    const { received: received2 } = await subscribeAndWait(rtChannel(slug, 'feed'));
    await pub.publishFeedItem(slug, {
      id: 'fixed-id-1',
      at: new Date().toISOString(),
      kind: 'system',
      text: 'phase 2 started',
    });
    const msg2 = await received2;
    expect(msg2.seq).toBe(2);
    expect((msg2.item as Record<string, unknown>).id).toBe('fixed-id-1');

    // 스트림에 seq/item 필드로 기록됨
    const stream = await redis.xrange(feedStreamKey(slug), '-', '+');
    expect(stream).toHaveLength(2);
    const fields = stream[0][1];
    const obj: Record<string, string> = {};
    for (let i = 0; i + 1 < fields.length; i += 2) obj[fields[i]] = fields[i + 1];
    expect(obj.seq).toBe('1');
    expect(JSON.parse(obj.item).text).toBe('alpha solved easy-pwning');

    await redis.del(feedStreamKey(slug));
    await redis.del(`seq:${slug}:feed`);
    expect(errors).toHaveLength(0);
  });

  it('피드 스트림이 MAXLEN ~1000으로 캡된다', async () => {
    const slug = uniqueSlug('pub-cap');
    const pub = createRedisPublisher(redis, (op, err) => errors.push({ op, err }));
    const N = 1005;
    for (let i = 0; i < N; i++) {
      await pub.publishFeedItem(slug, {
        at: new Date().toISOString(),
        kind: 'system',
        text: `item ${i}`,
      });
    }
    const len = await redis.xlen(feedStreamKey(slug));
    // MAXLEN ~ 는 근사 트림: 1000 부근 유지
    expect(len).toBeGreaterThanOrEqual(990);
    expect(len).toBeLessThanOrEqual(1010);
    // 최근 항목은 보존
    const last = await redis.xrevrange(feedStreamKey(slug), '+', '-', 'COUNT', 1);
    const fields = last[0][1];
    const obj: Record<string, string> = {};
    for (let i = 0; i + 1 < fields.length; i += 2) obj[fields[i]] = fields[i + 1];
    expect(JSON.parse(obj.item).text).toBe(`item ${N - 1}`);
    await redis.del(feedStreamKey(slug));
    await redis.del(`seq:${slug}:feed`);
  }, 60_000);

  it('publishAnnouncement / publishInstanceUpdate 채널 왕복', async () => {
    const slug = uniqueSlug('pub-ann');
    const pub = createRedisPublisher(redis, (op, err) => errors.push({ op, err }));
    const announcement = {
      id: 'ann-1',
      eventId: 'ev-1',
      title: '페이즈 2 시작',
      body: '곧 시작합니다',
      priority: 'important' as const,
      publishedAt: new Date().toISOString(),
      createdBy: 'user-1',
    };
    const { received: annReceived } = await subscribeAndWait(rtChannel(slug, 'announcement'));
    await pub.publishAnnouncement(slug, announcement);
    const ann = await annReceived;
    expect(ann.type).toBe('announcement');
    expect(ann.eventSlug).toBe(slug);
    expect(ann.announcement).toEqual(announcement);

    const instance = {
      id: 'inst-1',
      eventId: 'ev-1',
      teamId: 'team-1',
      provider: 'docker' as const,
      providerRef: null,
      kind: 'challenge_service' as const,
      refId: null,
      status: 'running' as const,
      lastAccessedAt: null,
      createdAt: new Date().toISOString(),
      destroyedAt: null,
    };
    const { received: instReceived } = await subscribeAndWait(rtChannel(slug, 'instance'));
    await pub.publishInstanceUpdate(slug, 'alpha', instance);
    const inst = await instReceived;
    expect(inst.type).toBe('instance');
    expect(inst.eventSlug).toBe(slug);
    expect(inst.teamSlug).toBe('alpha');
    expect(inst.instance).toEqual(instance);
    expect(errors).toHaveLength(0);
  });

  it('publish 실패가 호출자에게 던져지지 않는다 (fire-and-forget 안전)', async () => {
    // 연결이 없는 더미 Redis 옵션으로 실패를 유도: quit된 클라이언트 사용
    const dead = makeTestRedis();
    await dead.connect();
    await dead.quit(); // 종료된 연결 — publish는 에러를 냄
    const pub = createRedisPublisher(dead, (op, err) => errors.push({ op, err }));
    await expect(
      pub.publishLeaderboard('whatever', []),
    ).resolves.toBeUndefined();
    await expect(
      pub.publishFeedItem('whatever', { at: new Date().toISOString(), kind: 'system', text: 'x' }),
    ).resolves.toBeUndefined();
    expect(errors.length).toBeGreaterThan(0);
    dead.disconnect();
  });
});