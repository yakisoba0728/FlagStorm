/**
 * WebSocket 게이트웨이 (FR-R1/R2) — GET /ws?event={eventSlug}[&token={session}].
 *
 * 아키텍처 (조사 03 §5):
 * - 서버당 공유 Redis 구독자 1개가 `rt:{eventSlug}:{kind}` 채널을 구독하고
 *   로컬 EventEmitter(eventSlug별)로 재전파한다.
 * - 각 WS 연결은 자기 채널 Set에 맞춰 EventEmitter를 구독/해제하고,
 *   공유 구독자의 Redis 채널 참조 카운트를 관리한다 (마지막 구독자 해제 시 UNSUBSCRIBE).
 *
 * 보안 (보안 검토 반영):
 * - 연결 시 세션 토큰 검증 — REST와 동일한 Stream A auth.ts의 verifyToken 재사용
 *   (HMAC-SHA256 서명 + exp + payload 구조). 추출 우선순위:
 *   쿼리 `?token=`(비브라우저 클라이언트) > 쿠키 `flagstorm_session`(SESSION_COOKIE,
 *   REST와 동일 쿠키명) > 쿠키 `token`(레거시 호환). 토큰이 있지만 유효하지 않으면
 *   HTTP 401 (업그레이드 전 거부). 토큰이 없으면 익명 읽기 전용 연결 허용
 *   (관전 화면: 구독/수신만 가능, submit은 ack 'unauthorized', admin 채널은 role 게이팅).
 *   NFR-6: `?token=` 사용 시 접근 로그에 원문 토큰이 남지 않도록 URL 마스킹(maskTokenInUrl).
 *   시크릿: opts.authSecret > env FLAGSTORM_WS_AUTH_SECRET > env SESSION_SECRET.
 *   (방어적으로 미인증 연결에서 submit이 도달하면 ack error code 'unauthorized')
 * - admin 채널 role 게이팅: role이 organizer/admin인 연결만 `admin` 채널 구독 허용
 *   (인스턴스 내부 엔드포인트 정보 유출 방지).
 * - submit 레이트 리밋: 이벤트 설정 rateLimits.submissionsPerMinPerTeam(또는 opts
 *   기본값) — Redis INCR+TTL 60초 창, 키 `rl:{eventId}:{teamId}:submits`
 *   (REST 경로와 동일 스키마; teamId 클레임 없으면 userId로 대체).
 * - 연결당 메시지 수 상한(기본 분당 120), 메시지당 채널 수 상한(기본 20),
 *   연결당 총 채널 수 상한(기본 50), maxPayload 기본 64KB.
 * - 채널 슬러그는 패턴 `^[a-z0-9-]{3,40}$` 검증.
 * - 연결 종료 시 리스너/구독 해제(cleanup)로 미사용 emitter/channel 정리.
 *
 * 클라이언트 → 서버: subscribe / unsubscribe / submit (shared WsClientMessage).
 * 서버 → 클라이언트: leaderboard / feed / announcement / instance / ack / error
 * (shared WsServerMessage). feed 메시지는 seq 보존(FR-R2 갭 충전).
 *
 * Heartbeat: 30초 ping, pong 없으면 연결 종료.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import type { Redis } from 'ioredis';
import type {
  Submission,
  SubmitFlagRequest,
  WsChannel,
  WsClientMessage,
  WsServerMessage,
} from '@flagstorm/shared';
import { SESSION_COOKIE, verifyToken, type TokenPayload } from '../api/auth.js';
import { feedSeqKey, feedStreamKey, rtChannel } from './redis-publisher.js';
import type { LeaderboardExtras, PhaseLeaderboardExtras } from './leaderboard.js';
import type { LeaderboardService } from './types.js';

/** 토큰 검증 통과 시 onSubmit에 전달되는 인증 컨텍스트 */
export interface WsAuthContext {
  /** 토큰 payload의 `sub` 클레임 (사용자 id) */
  userId: string;
  /** 토큰 payload의 `teamId` 클레임 (없으면 null — 레이트 리밋 신원은 userId 대체) */
  teamId: string | null;
  /** 토큰 payload의 `role` 클레임 (Stream A: player/author/organizer/admin) */
  role: string;
  /** 전체 payload 클레임 */
  claims: Record<string, unknown>;
}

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
  /**
   * submit 처리기 — 없으면 ack ok:false code:'not_configured'.
   * 4번째 인자로 검증된 인증 컨텍스트(사용자/팀)가 전달된다.
   */
  onSubmit?: (
    eventSlug: string,
    challengeSlug: string,
    req: SubmitFlagRequest,
    auth: WsAuthContext,
  ) => Promise<WsSubmitResult>;
  /**
   * 세션 토큰 HMAC-SHA256 서명 시크릿.
   * 미지정 시 env `FLAGSTORM_WS_AUTH_SECRET` → env `SESSION_SECRET`(Stream A와 공유)
   * 순으로 사용. 셋 다 없으면 registerWs가 throw (fail-fast).
   */
  authSecret?: string;
  /** 메시지 최대 바이트 (기본 64KB) — websocket 플러그인 maxPayload */
  maxPayload?: number;
  /** 연결당 분당 메시지 수 상한 (기본 120) */
  maxMessagesPerMin?: number;
  /** subscribe/unsubscribe 메시지당 채널 수 상한 (기본 20) */
  maxChannelsPerMessage?: number;
  /** 연결당 총 채널 수 상한 (기본 50) */
  maxChannelsPerConnection?: number;
  /**
   * 팀당 분당 제출 수 기본값 (기본 60 = DEFAULT_EVENT_CONFIG 값).
   * 이벤트 config의 rateLimits.submissionsPerMinPerTeam이 있으면 우선 (리더보드
   * 서비스의 resolveEvent가 submissionsPerMin으로 노출하는 경우).
   */
  submissionsPerMin?: number;
  /** 하트비트 주기 (기본 30_000ms) — 테스트에서 단축 가능 */
  heartbeatMs?: number;
}

const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_MAX_PAYLOAD = 64 * 1024;
const DEFAULT_MAX_MESSAGES_PER_MIN = 120;
const DEFAULT_MAX_CHANNELS_PER_MESSAGE = 20;
const DEFAULT_MAX_CHANNELS_PER_CONNECTION = 50;
const DEFAULT_SUBMISSIONS_PER_MIN = 60;
const MESSAGE_WINDOW_MS = 60_000;
const RATE_LIMIT_WINDOW_SEC = 60;

/** 이벤트/팀 슬러그 패턴 (소문자·숫자·하이픈, 3~40자) */
const SLUG_PATTERN = /^[a-z0-9-]{3,40}$/;

const WS_CHANNEL_KINDS = new Set(['leaderboard', 'feed', 'team', 'admin']);

/**
 * Stream A auth.ts verifyToken(HMAC-SHA256 서명 + exp + 구조) 결과를
 * WS 인증 컨텍스트로 매핑한다. 검증 자체는 REST와 동일한 verifyToken 재사용.
 */
export function wsAuthFromTokenPayload(payload: TokenPayload): WsAuthContext {
  const claims: Record<string, unknown> = { ...payload };
  return {
    userId: payload.sub,
    teamId: typeof claims.teamId === 'string' && claims.teamId ? claims.teamId : null,
    role: payload.role,
    claims,
  };
}

/**
 * NFR-6: 접근 로그용 URL에서 `?token=` 쿼리 파라미터를 마스킹한다.
 * 예: '/ws?event=demo&token=abc.def.ghi' → '/ws?event=demo&token=***'
 */
export function maskTokenInUrl(url: string): string {
  return url.replace(/([?&]token=)[^&]*/, '$1***');
}

/**
 * 테스트/서버 공용: HMAC-SHA256 서명 JWT식 토큰 생성.
 * Stream A verifyToken이 `exp`를 요구하므로 — 미지정 시 기본 1시간 만료로
 * 채운다 (payload에 exp를 직접 넣으면 그것으로 덮어써짐).
 * 형상: `{ sub, role, exp, ...추가클레임 }` (TokenPayload 호환).
 */
export function signWsToken(
  secret: string,
  payload: Record<string, unknown>,
  header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' },
): string {
  const full: Record<string, unknown> = {
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...payload,
  };
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(full)).toString('base64url');
  const s = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}

/**
 * 토큰 추출 우선순위:
 * 1. 쿼리 `?token=` — 비브라우저 클라이언트용 (접근 로그 마스킹은 preHandler에서 수행)
 * 2. 쿠키 `flagstorm_session` — SESSION_COOKIE, REST와 동일 쿠키명 (브라우저 WS)
 * 3. 쿠키 `token` — 레거시 호환
 */
function extractToken(query: unknown, cookieHeader: string | undefined): string | null {
  if (query && typeof query === 'object') {
    const q = (query as Record<string, unknown>).token;
    if (typeof q === 'string' && q) return q;
    if (Array.isArray(q) && typeof q[0] === 'string' && q[0]) return q[0];
  }
  if (typeof cookieHeader === 'string') {
    const cookies: Record<string, string> = {};
    for (const pair of cookieHeader.split(';')) {
      const idx = pair.indexOf('=');
      if (idx < 0) continue;
      const name = pair.slice(0, idx).trim();
      let value = pair.slice(idx + 1).trim();
      try {
        value = decodeURIComponent(value);
      } catch {
        /* URI 디코딩 실패 시 원문 사용 */
      }
      if (name && value) cookies[name] = value;
    }
    if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
    if (cookies.token) return cookies.token;
  }
  return null;
}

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

/** 첫 submit 시 1회 해석·캐시되는 이벤트 정보 (레이트 리밋 키/한도) */
interface ConnEventInfo {
  id: string | null;
  submissionsPerMin: number;
}

export async function registerWs(app: FastifyInstance, opts: RegisterWsOptions): Promise<void> {
  const secret =
    opts.authSecret ?? process.env.FLAGSTORM_WS_AUTH_SECRET ?? process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error(
      'registerWs: 세션 토큰 검증을 위해 authSecret(opts) 또는 환경변수 FLAGSTORM_WS_AUTH_SECRET / SESSION_SECRET 이 필요합니다',
    );
  }
  const maxPayload = opts.maxPayload ?? DEFAULT_MAX_PAYLOAD;
  const maxMessagesPerMin = opts.maxMessagesPerMin ?? DEFAULT_MAX_MESSAGES_PER_MIN;
  const maxChannelsPerMessage = opts.maxChannelsPerMessage ?? DEFAULT_MAX_CHANNELS_PER_MESSAGE;
  const maxChannelsPerConnection =
    opts.maxChannelsPerConnection ?? DEFAULT_MAX_CHANNELS_PER_CONNECTION;
  const defaultSubmissionsPerMin = opts.submissionsPerMin ?? DEFAULT_SUBMISSIONS_PER_MIN;

  await app.register(websocket, { options: { maxPayload } });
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

  // ── 라우트: GET /ws?event={slug}[&token=...] ────────────────
  app.get(
    '/ws',
    {
      websocket: true,
      preHandler: async (req: FastifyRequest, reply) => {
        const q = req.query as { event?: unknown; token?: unknown } | undefined;

        // 1) 이벤트 슬러그: 필수 + 패턴 검증
        const event = typeof q?.event === 'string' ? q.event.trim() : '';
        if (!event || !SLUG_PATTERN.test(event)) {
          await reply.code(400).send({
            statusCode: 400,
            error: 'Bad Request',
            message:
              "Query parameter 'event' is required and must match /^[a-z0-9-]{3,40}$/",
          });
          return;
        }

        // 2) 세션 토큰: 쿼리 ?token= 또는 쿠키(flagstorm_session/token).
        //    토큰이 없으면 익명 읽기 전용 연결 허용 (관전 화면 — 구독/수신만).
        //    검증은 REST와 동일한 Stream A auth.ts verifyToken (서명+만료+구조).
        const token = extractToken(q, req.headers.cookie);
        if (token) {
          try {
            const payload = verifyToken(token, secret);
            (req as FastifyRequest & { wsAuth?: WsAuthContext }).wsAuth =
              wsAuthFromTokenPayload(payload);
          } catch {
            await reply.code(401).send({
              statusCode: 401,
              error: 'Unauthorized',
              message: 'Invalid or expired session token',
            });
            return;
          }
          // NFR-6: ?token= 사용 시 접근 로그에 원문 토큰이 남지 않도록 마스킹
          // (토큰 추출 완료 후 — 쿼리 파싱에는 영향 없음. fastify의 request.url은
          //  raw.url의 getter이므로 raw.url만 치환하면 로그에도 반영된다)
          req.raw.url = maskTokenInUrl(req.raw.url ?? '');
        }
        // 익명(토큰 없음): wsAuth 미부착 — 핸들러의 방어 분리가
        // submit을 ack 'unauthorized'로 응답하고, admin 채널은 role 게이팅으로 거부됨.
      },
    },
    async (socket, req) => {
      const connEventSlug = String((req.query as { event: string }).event).trim();
      const auth = (req as FastifyRequest & { wsAuth?: WsAuthContext }).wsAuth;
      ensureEmitter(connEventSlug);

      /** 클라이언트 채널 → Redis 채널 매핑 (중복 카운트 허용) */
      const chanCounts = new Map<string, number>();
      /** 이벤트별 리스너 참조 카운트 */
      const emitterRefs = new Map<string, number>();
      /** 첫 submit에서 해석·캐시 (미해결: undefined) */
      let connEventInfo: ConnEventInfo | undefined;
      /** 연결당 메시지 창 (고정 60초 창) */
      let msgWindowStart = Date.now();
      let msgCount = 0;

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

      /** subscribe/unsubscribe 채널 배열 검증 — 문제 시 에러 메시지 후 null */
      function validateChannelList(msg: { channels?: unknown }): WsChannel[] | null {
        if (!Array.isArray(msg.channels)) {
          send({ type: 'error', message: 'channels must be an array' });
          return null;
        }
        const out: WsChannel[] = [];
        for (const ch of msg.channels) {
          if (!ch || typeof ch !== 'object' || !('kind' in ch)) {
            send({ type: 'error', message: 'invalid channel object' });
            return null;
          }
          const c = ch as Partial<WsChannel> & { kind?: unknown };
          if (typeof c.kind !== 'string' || !WS_CHANNEL_KINDS.has(c.kind)) {
            send({ type: 'error', message: `unknown channel kind: ${String(c.kind)}` });
            return null;
          }
          if (c.kind === 'team') {
            const teamSlug = (c as { teamSlug?: unknown }).teamSlug;
            if (typeof teamSlug !== 'string' || !SLUG_PATTERN.test(teamSlug)) {
              send({ type: 'error', message: "invalid teamSlug (pattern ^[a-z0-9-]{3,40}$)" });
              return null;
            }
          } else {
            const eventSlug = (c as { eventSlug?: unknown }).eventSlug;
            if (typeof eventSlug !== 'string' || !SLUG_PATTERN.test(eventSlug)) {
              send({ type: 'error', message: "invalid eventSlug (pattern ^[a-z0-9-]{3,40}$)" });
              return null;
            }
          }
          out.push(c as WsChannel);
        }
        return out;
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
        // 연결당 메시지 수 상한 (고정 60초 창)
        const now = Date.now();
        if (now - msgWindowStart >= MESSAGE_WINDOW_MS) {
          msgWindowStart = now;
          msgCount = 0;
        }
        msgCount += 1;
        if (msgCount > maxMessagesPerMin) {
          send({
            type: 'error',
            message: `too_many_messages: message rate limit exceeded (max ${maxMessagesPerMin}/min)`,
          });
          return;
        }

        let msg: WsClientMessage;
        try {
          msg = JSON.parse(rawDataToString(data)) as WsClientMessage;
        } catch {
          send({ type: 'error', message: 'invalid JSON' });
          return;
        }
        switch (msg.type) {
          case 'subscribe': {
            const channels = validateChannelList(msg);
            if (!channels) return;
            if (channels.length > maxChannelsPerMessage) {
              send({
                type: 'error',
                message: `too many channels in one message (max ${maxChannelsPerMessage})`,
              });
              return;
            }
            let capReported = false;
            for (const ch of channels) {
              // admin 채널 role 게이팅: organizer/admin 역할만 구독 허용
              // (인스턴스 내부 엔드포인트 정보 유출 방지)
              if (ch.kind === 'admin' && auth?.role !== 'organizer' && auth?.role !== 'admin') {
                send({
                  type: 'error',
                  message: 'admin channel requires role: organizer or admin',
                });
                continue;
              }
              for (const rc of redisChannelsFor(ch, connEventSlug)) {
                // 연결당 총 채널 수 상한 (기존 채널 재구독은 카운트 증가만)
                if (!chanCounts.has(rc) && chanCounts.size >= maxChannelsPerConnection) {
                  if (!capReported) {
                    send({
                      type: 'error',
                      message: `connection channel cap reached (max ${maxChannelsPerConnection})`,
                    });
                    capReported = true;
                  }
                  break;
                }
                addChannel(rc);
              }
            }
            break;
          }
          case 'unsubscribe': {
            const channels = validateChannelList(msg);
            if (!channels) return;
            for (const ch of channels) {
              for (const rc of redisChannelsFor(ch, connEventSlug)) removeChannel(rc);
            }
            break;
          }
          case 'submit': {
            const { requestId, challengeSlug, submission } = msg;
            if (!auth) {
              // preHandler가 미인증 연결을 401로 거부하지만, 방어적으로
              // submit이 도달하면 ack error code 'unauthorized'로 응답
              send({
                type: 'ack',
                requestId: typeof requestId === 'string' ? requestId : 'unknown',
                ok: false,
                error: {
                  code: 'unauthorized',
                  message: 'no authenticated session for this connection',
                },
              });
              return;
            }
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
                const extras = opts.leaderboard as Partial<LeaderboardExtras>;

                // 이벤트 해석 (첫 submit 1회, 연결당 캐시) — eventId + 레이트 리밋 한도
                if (connEventInfo === undefined) {
                  let id: string | null = null;
                  let limit = defaultSubmissionsPerMin;
                  if (extras.resolveEvent) {
                    const ev = await extras.resolveEvent(connEventSlug).catch(() => null);
                    if (ev) {
                      id = ev.id;
                      if (ev.submissionsPerMin !== undefined) limit = ev.submissionsPerMin;
                    }
                  }
                  connEventInfo = { id, submissionsPerMin: limit };
                }

                // 문제 존재 검증 — 리더보드 서비스가 추가 메서드를 제공하는 경우
                if (extras.challengeExists) {
                  let eventId = connEventInfo.id;
                  if (eventId === null && extras.resolveEvent) {
                    const ev = await extras.resolveEvent(connEventSlug).catch(() => null);
                    eventId = ev?.id ?? null;
                    connEventInfo = { ...connEventInfo, id: eventId };
                  }
                  if (eventId === null) {
                    send({
                      type: 'ack',
                      requestId,
                      ok: false,
                      error: { code: 'event_not_found', message: `event '${connEventSlug}' not found` },
                    });
                    return;
                  }
                  const exists = await extras.challengeExists(eventId, challengeSlug);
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

                // 레이트 리밋: 팀당 분당 N건 (Redis INCR + TTL 60초 창)
                // 키 스키마 `rl:{eventId}:{teamId}:submits` — teamId 클레임 없으면 userId
                const identity = auth.teamId ?? auth.userId;
                const rlKey = `rl:${connEventInfo.id ?? connEventSlug}:${identity}:submits`;
                const count = await opts.redis.incr(rlKey);
                if (count === 1) await opts.redis.expire(rlKey, RATE_LIMIT_WINDOW_SEC);
                if (count > connEventInfo.submissionsPerMin) {
                  send({
                    type: 'ack',
                    requestId,
                    ok: false,
                    error: {
                      code: 'rate_limited',
                      message: `submit rate limit exceeded (max ${connEventInfo.submissionsPerMin}/min)`,
                    },
                  });
                  return;
                }

                const result = await opts.onSubmit(connEventSlug, challengeSlug, submission, auth);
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

      // ── 초기 스냅샷: 리더보드 + 최근 피드 20건 ──────────────
      // 메시지 리스너 등록 후에 전송한다 — 클라이언트가 onopen 즉시 subscribe를
      // 보내도 유실되지 않도록 (리스너 등록 전 도착 메시지는 EventEmitter로 유실됨).
      try {
        const lb = await opts.leaderboard.getLeaderboard(connEventSlug);
        const seq = await currentFeedSeq(connEventSlug);
        send({ type: 'leaderboard', seq, eventSlug: connEventSlug, entries: lb.entries });

        // M4 T7 (§5.3): 하이브리드 이벤트 — 진행 중(active) 페이즈가 있으면
        // 페이즈별 리더보드를 phaseId와 함께 추가 전송 (기존 leaderboard 채널 재사용).
        // 통합 리더보드 메시지는 phaseId 없이 그대로 전송된다 (계약상 선택 필드).
        const phaseExtras = opts.leaderboard as Partial<PhaseLeaderboardExtras>;
        if (phaseExtras.getActivePhase && phaseExtras.getPhaseLeaderboard) {
          const active = await phaseExtras.getActivePhase(connEventSlug);
          if (active) {
            const plb = await phaseExtras.getPhaseLeaderboard(
              connEventSlug,
              active.slug,
            );
            send({
              type: 'leaderboard',
              seq,
              eventSlug: connEventSlug,
              entries: plb.entries,
              phaseId: active.id,
            });
          }
        }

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