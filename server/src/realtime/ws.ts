/**
 * WebSocket 게이트웨이 (FR-R1/R2) — GET /ws?event={eventSlug}.
 *
 * 아키텍처 (조사 03 §5):
 * - 서버당 공유 Redis 구독자 1개가 `rt:{eventSlug}:{kind}` 채널을 구독하고
 *   로컬 EventEmitter(eventSlug별)로 재전파한다.
 * - 각 WS 연결은 자기 채널 Set에 맞춰 EventEmitter를 구독/해제하고,
 *   공유 구독자의 Redis 채널 참조 카운트를 관리한다 (마지막 구독자 해제 시 UNSUBSCRIBE).
 *
 * 클라이언트 → 서버: subscribe / unsubscribe / submit (shared WsClientMessage).
 * 서버 → 클라이언트: leaderboard / feed / announcement / instance / ack / error
 * (shared WsServerMessage). feed 메시지는 seq 보존(FR-R2 갭 충전).
 *
 * Heartbeat: 30초 ping, pong 없으면 연결 종료.
 */
import { EventEmitter } from 'node:events';
import type { FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket as WS } from 'ws';
import type { Redis } from 'ioredis';
import type {
  Submission,
  SubmitFlagRequest,
  WsChannel,
  WsClientMessage,
  WsServerMessage,
} from '@flagstorm/shared';
import { feedSeqKey, feedStreamKey, rtChannel } from './redis-publisher.js';
import type { LeaderboardExtras } from './leaderboard.js';
import type { LeaderboardService } from './types.js';

export interface WsSubmitResult {
  ok: boolean;
  submission?: unknown;
  error?: { code: string; message: string };
}

export interface RegisterWsOptions {
  /** 퍼블리셔와 동일 Redis 인스턴스 (구독자는 이 연결에서 duplicate된다) */
  redis: Redis;
  /** 초기 리더보드 스냅샷 + (선택) 이벤트/문제 해석에 사용 */
  leaderboard: LeaderboardService;
  /** submit 처리기 — 없으면 ack ok:false code:'not_configured' */
  onSubmit?: (
    eventSlug: string,
    challengeSlug: string,
    req: SubmitFlagRequest,
  ) => Promise<WsSubmitResult>;
  /** 하트비트 주기 (기본 30_000ms) — 테스트에서 단축 가능 */
  heartbeatMs?: number;
}

const DEFAULT_HEARTBEAT_MS = 30_000;

/** `rt:{eventSlug}:{kind}` → eventSlug */
function eventSlugFromChannel(channel: string): string | null {
  const m = /^rt:([^:]+):[^:]+$/.exec(channel);
  return m ? m[1] : null;
}

/** WsChannel → Redis 채널 목록 (1:1 매핑) */
function redisChannelsFor(ch: WsChannel, connEventSlug: string): string[] {
  switch (ch.kind) {
    case 'leaderboard':
      return [rtChannel(ch.eventSlug, 'leaderboard')];
    case 'feed':
      return [rtChannel(ch.eventSlug, 'feed')];
    case 'admin':
      // 운영 채널: 공지 + 인스턴스 상태
      return [rtChannel(ch.eventSlug, 'announcement'), rtChannel(ch.eventSlug, 'instance')];
    case 'team':
      // team:{teamSlug} — 연결의 이벤트 기준 리더보드+피드 (팀 업데이트)
      return [rtChannel(connEventSlug, 'leaderboard'), rtChannel(connEventSlug, 'feed')];
  }
}

/** XADD/XRANGE 필드 배열([f1,v1,f2,v2,...]) → 객체 */
function fieldsToObject(fields: string[]): Record<string, string> {
  const obj: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) {
    obj[fields[i]] = fields[i + 1];
  }
  return obj;
}

/** ws RawData → 문자열 */
function rawDataToString(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

export async function registerWs(app: FastifyInstance, opts: RegisterWsOptions): Promise<void> {
  await app.register(websocket);
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  // ── 공유 구독자 + 이벤트별 EventEmitter ─────────────────────
  const ownSub = typeof opts.redis.duplicate === 'function';
  const sub: Redis = ownSub ? opts.redis.duplicate() : opts.redis;
  const emitters = new Map<string, EventEmitter>();
  /** Redis 채널별 참조 카운트 (공유 구독자 SUBSCRIBE/UNSUBSCRIBE 관리) */
  const redisRefCounts = new Map<string, number>();

  sub.on('error', (err) => app.log.warn({ err }, '[ws] shared redis subscriber error'));
  sub.on('message', (channel: string, message: string) => {
    const eventSlug = eventSlugFromChannel(channel);
    if (eventSlug) emitters.get(eventSlug)?.emit('message', channel, message);
  });

  function ensureEmitter(eventSlug: string): EventEmitter {
    let em = emitters.get(eventSlug);
    if (!em) {
      em = new EventEmitter();
      em.setMaxListeners(0); // 연결 수만큼 리스너 — 기본 경고 억제
      emitters.set(eventSlug, em);
    }
    return em;
  }

  function acquireRedisChannel(channel: string): void {
    const n = (redisRefCounts.get(channel) ?? 0) + 1;
    redisRefCounts.set(channel, n);
    if (n === 1) {
      void sub.subscribe(channel).catch((err) => app.log.warn({ err, channel }, '[ws] subscribe failed'));
    }
  }

  function releaseRedisChannel(channel: string): void {
    const n = redisRefCounts.get(channel) ?? 0;
    if (n <= 1) {
      redisRefCounts.delete(channel);
      void sub.unsubscribe(channel).catch((err) => app.log.warn({ err, channel }, '[ws] unsubscribe failed'));
    } else {
      redisRefCounts.set(channel, n - 1);
    }
  }

  /** 현재 피드 시퀀스 (FR-R2) — 리더보드 스냅샷 seq 스탬프용 */
  async function currentFeedSeq(eventSlug: string): Promise<number> {
    const v = await opts.redis.get(feedSeqKey(eventSlug));
    return v === null ? 0 : Number(v);
  }

  // ── 라우트: GET /ws?event={slug} ────────────────────────────
  app.get(
    '/ws',
    {
      websocket: true,
      preHandler: async (req, reply) => {
        const q = req.query as { event?: unknown } | undefined;
        const event = typeof q?.event === 'string' ? q.event.trim() : '';
        if (!event) {
          await reply.code(400).send({
            statusCode: 400,
            error: 'Bad Request',
            message: "Missing required query parameter: 'event'",
          });
        }
      },
    },
    async (socket, req) => {
      const connEventSlug = String((req.query as { event: string }).event).trim();
      ensureEmitter(connEventSlug);

      /** 클라이언트 채널 → Redis 채널 매핑 (중복 카운트 허용) */
      const chanCounts = new Map<string, number>();
      /** 이벤트별 리스너 참조 카운트 */
      const emitterRefs = new Map<string, number>();

      function send(msg: WsServerMessage): void {
        if (socket.readyState === socket.OPEN) {
          try {
            socket.send(JSON.stringify(msg));
          } catch (err) {
            app.log.warn({ err }, '[ws] send failed');
          }
        }
      }

      const listener = (channel: string, message: string): void => {
        if (!chanCounts.has(channel)) return;
        void (async () => {
          try {
            const payload = JSON.parse(message) as Record<string, unknown>;
            // 리더보드 스냅샷에는 seq가 없으므로 현재 피드 시퀀스로 스탬프 (WsLeaderboardMessage 계약)
            if (payload.type === 'leaderboard' && payload.seq === undefined) {
              const slug = typeof payload.eventSlug === 'string' ? payload.eventSlug : connEventSlug;
              payload.seq = await currentFeedSeq(slug);
            }
            send(payload as WsServerMessage);
          } catch (err) {
            app.log.warn({ err }, '[ws] forward failed');
          }
        })();
      };

      function addChannel(redisChannel: string): void {
        chanCounts.set(redisChannel, (chanCounts.get(redisChannel) ?? 0) + 1);
        acquireRedisChannel(redisChannel);
        const ev = eventSlugFromChannel(redisChannel);
        if (ev) {
          ensureEmitter(ev);
          emitterRefs.set(ev, (emitterRefs.get(ev) ?? 0) + 1);
          if (emitterRefs.get(ev) === 1) ensureEmitter(ev).on('message', listener);
        }
      }

      function removeChannel(redisChannel: string): void {
        const n = chanCounts.get(redisChannel) ?? 1;
        if (n <= 1) {
          chanCounts.delete(redisChannel);
          releaseRedisChannel(redisChannel);
        } else {
          chanCounts.set(redisChannel, n - 1);
        }
        const ev = eventSlugFromChannel(redisChannel);
        if (ev && emitterRefs.has(ev)) {
          const m = emitterRefs.get(ev)! - 1;
          if (m <= 0) {
            emitterRefs.delete(ev);
            ensureEmitter(ev).off('message', listener);
          } else {
            emitterRefs.set(ev, m);
          }
        }
      }

      // ── 초기 스냅샷: 리더보드 + 최근 피드 20건 ──────────────
      try {
        const lb = await opts.leaderboard.getLeaderboard(connEventSlug);
        const seq = await currentFeedSeq(connEventSlug);
        send({ type: 'leaderboard', seq, eventSlug: connEventSlug, entries: lb.entries });

        const recent = (await opts.redis.xrevrange(
          feedStreamKey(connEventSlug),
          '+',
          '-',
          'COUNT',
          20,
        )) as Array<[string, string[]]>;
        for (const [, fields] of [...recent].reverse()) {
          const obj = fieldsToObject(fields);
          if (!obj.item) continue;
          try {
            send({
              type: 'feed',
              seq: Number(obj.seq ?? 0),
              eventSlug: connEventSlug,
              item: JSON.parse(obj.item),
            });
          } catch {
            // 손상된 이력 항목은 건너뜀
          }
        }
      } catch (err) {
        app.log.warn({ err, eventSlug: connEventSlug }, '[ws] initial snapshot failed');
        send({ type: 'error', message: 'initial snapshot failed' });
      }

      // ── 하트비트: 30초 ping, pong 없으면 종료 ────────────────
      let alive = true;
      socket.on('pong', () => {
        alive = true;
      });
      const hb = setInterval(() => {
        if (!alive) {
          clearInterval(hb);
          socket.terminate();
          return;
        }
        alive = false;
        try {
          socket.ping();
        } catch {
          socket.terminate();
        }
      }, heartbeatMs);

      // ── 클라이언트 메시지 처리 ───────────────────────────────
      socket.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
        let msg: WsClientMessage;
        try {
          msg = JSON.parse(rawDataToString(data)) as WsClientMessage;
        } catch {
          send({ type: 'error', message: 'invalid JSON' });
          return;
        }
        switch (msg.type) {
          case 'subscribe': {
            if (!Array.isArray(msg.channels)) {
              send({ type: 'error', message: 'subscribe: channels must be an array' });
              return;
            }
            for (const ch of msg.channels) {
              if (!ch || typeof ch !== 'object' || !('kind' in ch)) continue;
              for (const rc of redisChannelsFor(ch as WsChannel, connEventSlug)) addChannel(rc);
            }
            break;
          }
          case 'unsubscribe': {
            if (!Array.isArray(msg.channels)) {
              send({ type: 'error', message: 'unsubscribe: channels must be an array' });
              return;
            }
            for (const ch of msg.channels) {
              if (!ch || typeof ch !== 'object' || !('kind' in ch)) continue;
              for (const rc of redisChannelsFor(ch as WsChannel, connEventSlug)) removeChannel(rc);
            }
            break;
          }
          case 'submit': {
            const { requestId, challengeSlug, submission } = msg;
            if (typeof requestId !== 'string' || typeof challengeSlug !== 'string' || !submission) {
              send({ type: 'error', message: 'submit: requestId, challengeSlug, submission required' });
              return;
            }
            void (async () => {
              try {
                if (!opts.onSubmit) {
                  send({
                    type: 'ack',
                    requestId,
                    ok: false,
                    error: { code: 'not_configured', message: 'submit handler not configured' },
                  });
                  return;
                }
                // 문제 존재 검증 — leaderboard 서비스가 추가 메서드를 제공하는 경우
                const extras = opts.leaderboard as Partial<LeaderboardExtras>;
                if (extras.resolveEvent && extras.challengeExists) {
                  const ev = await extras.resolveEvent(connEventSlug);
                  if (!ev) {
                    send({
                      type: 'ack',
                      requestId,
                      ok: false,
                      error: { code: 'event_not_found', message: `event '${connEventSlug}' not found` },
                    });
                    return;
                  }
                  const exists = await extras.challengeExists(ev.id, challengeSlug);
                  if (!exists) {
                    send({
                      type: 'ack',
                      requestId,
                      ok: false,
                      error: {
                        code: 'challenge_not_found',
                        message: `challenge '${challengeSlug}' not found in event '${connEventSlug}'`,
                      },
                    });
                    return;
                  }
                }
                const result = await opts.onSubmit(connEventSlug, challengeSlug, submission);
                send({
                  type: 'ack',
                  requestId,
                  ok: result.ok,
                  submission: result.submission as Submission | undefined,
                  error: result.error,
                });
              } catch (err) {
                send({
                  type: 'ack',
                  requestId,
                  ok: false,
                  error: { code: 'internal_error', message: err instanceof Error ? err.message : String(err) },
                });
              }
            })();
            break;
          }
          default:
            send({ type: 'error', message: `unknown message type: ${String((msg as { type?: unknown }).type)}` });
        }
      });

      // ── 정리: close/error 시 리스너 + Redis 구독 해제 ────────
      const cleanup = (): void => {
        clearInterval(hb);
        for (const rc of chanCounts.keys()) {
          removeChannel(rc);
        }
        chanCounts.clear();
        emitterRefs.clear();
      };
      socket.on('close', cleanup);
      socket.on('error', () => {
        // terminate가 close를 유발 — cleanup은 close 핸들러가 수행
      });
    },
  );

  // 서버 종료 시 공유 구독자 정리 (duplicate로 만든 경우만)
  app.addHook('onClose', async () => {
    if (ownSub) {
      try {
        await sub.quit();
      } catch {
        sub.disconnect();
      }
    }
  });
}