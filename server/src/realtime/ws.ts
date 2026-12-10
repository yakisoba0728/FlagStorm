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
 *   (HMAC-SHA256 서명 + exp + payload 구조). 추출 우선순위 (보안 M-1 쿠키 우선):
 *   쿠키 `flagstorm_session`(SESSION_COOKIE, REST와 동일 쿠키명 — 동일 출처
 *   브라우저 WS는 쿠키 자동 전송) > 쿼리 `?token=`(비브라우저 클라이언트 전용)
 *   > 쿠키 `token`(레거시 호환). 토큰이 있지만 유효하지 않으면 HTTP 401
 *   (업그레이드 전 거부). 토큰이 없으면 익명 읽기 전용 연결 허용 (관전 화면:
 *   구독/수신만 가능, submit은 ack 'unauthorized', admin 채널은 role 게이팅).
 *   NFR-6: `?token=` 사용 시 접근 로그에 원문 토큰이 남지 않도록 URL 마스킹(maskTokenInUrl).
 *   시크릿: opts.authSecret > env FLAGSTORM_WS_AUTH_SECRET > env SESSION_SECRET.
 *   (방어적으로 미인증 연결에서 submit이 도달하면 ack error code 'unauthorized')
 * - 역할 DB 재확인 (보안 M-3): opts.loadUserRole 제공 시 토큰의 role 클레임 대신
 *   DB 사용자 행의 역할로 admin 채널 게이팅을 판정 — 역할 변경이 토큰 만료
 *   (TOKEN_TTL)를 기다리지 않고 다음 연결부터 반영된다.
 * - admin 채널 role 게이팅: role이 organizer/admin인 연결만 `admin` 채널 구독 허용
 *   (인스턴스 내부 엔드포인트 정보 유출 방지).
 * - submit 본문 검증 (보안 M1): REST와 동일한 submitSchema(api/submissions)로
 *   검증 — 무제한 payload·잘못된 kind 차단 (validation_error ack).
 * - submit 레이트 리밋: 이벤트 설정 rateLimits.submissionsPerMinPerTeam(또는 opts
 *   기본값) — Redis INCR+EXPIRE NX(TTL 60초 창, 실패 시 다음 제출에서 자가 복구),
 *   키 `rl:{eventId}:{신원}:submits`. 신원 우선순위 (보안 M2):
 *   opts.resolveRateLimitIdentity(예: 팀 id — REST와 같은 quota 버킷) >
 *   auth.teamId 클레임 > auth.userId 폴백.
 * - 연결당 메시지 수 상한(기본 분당 120), 메시지당 채널 수 상한(기본 20),
 *   연결당 총 채널 수 상한(기본 50), maxPayload 기본 64KB.
 * - 채널 슬러그는 패턴 `^[a-z0-9-]{3,40}$` 검증.
 * - 연결 종료 시 리스너/구독 해제(cleanup)로 미사용 emitter/channel 정리.
 *
 * 성능 (성능 검토 반영):
 * - perMessageDeflate 활성화(threshold 1KB) — 리더보드 JSON 스냅샷 압축 (H-3).
 * - 리더보드 브로드캐스트 코얼레스는 publisher측 (redis-publisher.ts, H-3).
 * - 피드 시퀀스 스탬프는 publisher 발행측 1회 (H-4); WS 폴백 스탬프는
 *   seq 없는 리더보드 메시지에 한해 유지. 변경 불필요 메시지는 원시 문자열
 *   그대로 전달 (parse/stringify 왕복 제거, H-4).
 *
 * 클라이언트 → 서버: subscribe / unsubscribe / submit (shared WsClientMessage).
 * 서버 → 클라이언트: leaderboard / feed / announcement / instance / ack / error
 * (shared WsServerMessage). feed 메시지는 seq 보존(FR-R2 갭 충전).
 *
 * FR-R2 재연결 갭 충전: subscribe에 `fromSeq`(양의 정수, 클라이언트 계약
 * lastSeenSeq+1)를 싣으면 서버가 피드 스트림(XADD seq 필드)에서
 * `seq >= fromSeq`인 항목을 최근 200건 상한으로 seq 오름차순 재생한다.
 * 미지정 시 현행 동작(초기 스냅샷 + 라이브 수신) — 하위 호환.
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
import { submitSchema } from '../api/submissions.js';
import { rateLimitHit } from '../api/helpers.js';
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
  /**
   * 사용자 역할 DB 재확인 (보안 M-3) — 제공 시 preHandler가 토큰의 role 클레임
   * 대신 이 resolver의 결과를 신뢰한다. 역할 변경(admin→player 등)이 토큰 만료
   * (최대 TOKEN_TTL)를 기다리지 않고 다음 WS 연결부터 반영된다.
   * null 반환 = 사용자 없음 → 401. 미제공 시 토큰 클레임 trust (하위 호환).
   */
  loadUserRole?: (userId: string) => Promise<string | null>;
  /**
   * 레이트 리밋 신원 해결 (보안 M2) — 제공 시 첫 submit에서 1회 호출·연결당
   * 캐시된다. 반환값(예: 팀 id)이 `rl:{eventId}:{신원}:submits` 키의 신원이
   * 되어 REST(`rl:{event.id}:{team.id}:submits`)와 같은 quota 버킷을 공유한다.
   * null/미제공 시 `auth.teamId ?? auth.userId`로 폴백 (기존 동작).
   */
  resolveRateLimitIdentity?: (userId: string, eventSlug: string) => Promise<string | null>;
}

const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_MAX_PAYLOAD = 64 * 1024;
const DEFAULT_MAX_MESSAGES_PER_MIN = 120;
const DEFAULT_MAX_CHANNELS_PER_MESSAGE = 20;
const DEFAULT_MAX_CHANNELS_PER_CONNECTION = 50;
const DEFAULT_SUBMISSIONS_PER_MIN = 60;
const MESSAGE_WINDOW_MS = 60_000;
/**
 * FR-R2 갭 충전 재생 상한 — 피드 스트림은 MAXLEN ~1000으로 유한하지만
 * 구독당 재생은 최근 200건으로 게이트한다 (대형 재생의 대역폭/처리 억제).
 * 그 이전 갭은 초기 스냅샷(최근 20건)이 커버하는 근접 이력이다.
 */
const FEED_GAP_REPLAY_LIMIT = 200;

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
 * 토큰 추출 우선순위 (보안 M-1 — 쿠키 우선):
 * 1. 쿠키 `flagstorm_session` — SESSION_COOKIE, REST와 동일 쿠키명. 동일 출처
 *    브라우저 WS는 쿠키를 자동 전송하므로 URL 토큰(액세스 로그 평문 노출)에
 *    의존하지 않는다 — `?token=`은 비브라우저 클라이언트 전용으로 유지.
 * 2. 쿼리 `?token=` — 비브라우저 클라이언트용 (접근 로그 마스킹은 preHandler에서 수행)
 * 3. 쿠키 `token` — 레거시 호환
 */
function extractToken(query: unknown, cookieHeader: string | undefined): string | null {
  const cookies: Record<string, string> = {};
  if (typeof cookieHeader === 'string') {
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
  }
  // 1) 쿠키 우선 — 동일 출처 브라우저 연결은 쿠키로 인증
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  // 2) 쿼리 토큰 — 비브라우저 클라이언트
  if (query && typeof query === 'object') {
    const q = (query as Record<string, unknown>).token;
    if (typeof q === 'string' && q) return q;
    if (Array.isArray(q) && typeof q[0] === 'string' && q[0]) return q[0];
  }
  // 3) 레거시 쿠키
  if (cookies.token) return cookies.token;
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
  /**
   * 보안 M2 — resolveRateLimitIdentity로 해결된 레이트 리밋 신원 (예: 팀 id,
   * REST와 quota 버킷 공유). null = 해결 실패/미제공 → auth.teamId/userId 폴백.
   */
  rateLimitIdentity: string | null;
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

  // perMessageDeflate (성능 H-3): JSON 리더보드 스냅샷(~25KB@1000팀) 압축으로
  // 와이어 bytes 70~90% 절감. threshold 1KB — ack/error 등 작은 메시지는
  // 압축 생략 (CPU 절약). ws 클라이언트는 permessage-deflate 협상을 자동 지원.
  await app.register(websocket, {
    options: { maxPayload, perMessageDeflate: { threshold: 1024 } },
  });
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
          let payload: TokenPayload;
          try {
            payload = verifyToken(token, secret);
          } catch {
            await reply.code(401).send({
              statusCode: 401,
              error: 'Unauthorized',
              message: 'Invalid or expired session token',
            });
            return;
          }
          // 보안 M-3: 역할을 DB 사용자 행에서 재확인 — 토큰의 오래된 role 클레임을
          // trust하지 않는다. 역할 변경(admin→player)이 토큰 만료(TOKEN_TTL)를
          // 기다리지 않고 다음 WS 연결부터 admin 채널 게이팅에 반영된다.
          // (미제공 시 토큰 클레임 trust — 하위 호환)
          if (opts.loadUserRole) {
            const role = await opts.loadUserRole(payload.sub);
            if (role === null) {
              await reply.code(401).send({
                statusCode: 401,
                error: 'Unauthorized',
                message: 'User no longer exists',
              });
              return;
            }
            payload.role = role as TokenPayload['role'];
          }
          (req as FastifyRequest & { wsAuth?: WsAuthContext }).wsAuth =
            wsAuthFromTokenPayload(payload);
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

      /** 직렬화된 원시 문자열을 그대로 전송 (성능 H-4 — 재직렬화 왕복 제거) */
      function sendRaw(raw: string): void {
        if (socket.readyState === socket.OPEN) {
          try {
            socket.send(raw);
          } catch (err) {
            app.log.warn({ err }, '[ws] send failed');
          }
        }
      }

      const listener = (channel: string, message: string): void => {
        if (!chanCounts.has(channel)) return;
        void (async () => {
          try {
            // 성능 H-4 fast path: 리더보드 채널 외(feed/announcement/instance)는
            // seq 스탬프가 필요 없어 원시 문자열 그대로 전달 (parse/stringify 생략).
            if (!channel.endsWith(':leaderboard')) {
              sendRaw(message);
              return;
            }
            const payload = JSON.parse(message) as Record<string, unknown>;
            // 리더보드 스냅샷에는 seq가 없으므로 현재 피드 시퀀스로 스탬프 (WsLeaderboardMessage 계약)
            if (payload.type === 'leaderboard' && payload.seq === undefined) {
              const slug = typeof payload.eventSlug === 'string' ? payload.eventSlug : connEventSlug;
              payload.seq = await currentFeedSeq(slug);
              send(payload as WsServerMessage);
            } else {
              // 발행자가 seq를 스탬프한 일반 경로 — 원시 전달 (재직렬화 생략)
              sendRaw(message);
            }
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

      /**
       * FR-R2 재연결 갭 충전 — 피드 스트림(XADD에 seq 필드 기록된 이력)에서
       * `seq >= fromSeq`인 항목을 읽어 seq 오름차순으로 전송한다.
       *
       * 계약: 클라이언트는 `fromSeq = lastSeenSeq + 1`(요청하는 첫 seq)을 보낸다
       * → 포함 비교(>=)가 정합이다. 같은 이벤트의 중복 feed 채널은 1회만 재생
       * (eventSlug dedup). 재생 실패는 로그만 — 구독 자체는 유효(라이브 수신 계속).
       *
       * 순서: 구독 등록(addChannel) 후 비동기 재생 — 재생 중 도착하는 라이브
       * 항목을 유실하지 않는다. 라이브/재생 중복은 클라이언트가 seq로 dedup한다
       * (FR-R2 갭 충전 계약 — 서버는 at-least-once 재생).
       */
      async function replayFeedGap(channels: WsChannel[], fromSeq: number): Promise<void> {
        const eventSlugs = new Set<string>();
        for (const ch of channels) {
          if (ch.kind === 'feed') eventSlugs.add(ch.eventSlug);
        }
        for (const eventSlug of eventSlugs) {
          try {
            // 최근 N건만 재생 (초기 스냅샷의 XREVRANGE 패턴 재사용) —
            // XREVRANGE는 최신 역순이므로 reverse()가 seq 오름차순이 된다.
            const recent = (await opts.redis.xrevrange(
              feedStreamKey(eventSlug),
              '+',
              '-',
              'COUNT',
              FEED_GAP_REPLAY_LIMIT,
            )) as Array<[string, string[]]>;
            for (const [, fields] of [...recent].reverse()) {
              const obj = fieldsToObject(fields);
              if (!obj.item) continue;
              const seq = Number(obj.seq ?? 0);
              if (!Number.isFinite(seq) || seq < fromSeq) continue;
              try {
                send({ type: 'feed', seq, eventSlug, item: JSON.parse(obj.item) });
              } catch {
                // 손상된 이력 항목은 건너뜀 (초기 스냅샷과 동일 관행)
              }
            }
          } catch (err) {
            app.log.warn({ err, eventSlug, fromSeq }, '[ws] feed gap replay failed');
          }
        }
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
            // FR-R2 재연결 갭 충전: fromSeq(양수 정수) 지정 시 피드 스트림에서
            // seq >= fromSeq인 항목을 seq 오름차순으로 재생 (replayFeedGap 참조).
            // 클라이언트 계약: fromSeq = lastSeenSeq + 1 (요청하는 첫 seq).
            // 미지정/비정수/0 이하이면 현행과 동일 (재생 없음, 스냅샷+라이브).
            if (
              typeof msg.fromSeq === 'number' &&
              Number.isInteger(msg.fromSeq) &&
              msg.fromSeq > 0
            ) {
              void replayFeedGap(channels, msg.fromSeq);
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
            // 보안 M1: REST와 동일한 submitSchema로 본문 검증 — WS 경로는 이전까지
            // shallow check만 해 무제한 payload(DB bloat/DoS)·잘못된 kind가 통과였다.
            // 검증 실패는 onSubmit/레이트 리밋 소비 전에 차단한다.
            const parsedSubmission = submitSchema.safeParse(submission);
            if (!parsedSubmission.success) {
              send({
                type: 'ack',
                requestId,
                ok: false,
                error: {
                  code: 'validation_error',
                  message: parsedSubmission.error.issues
                    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
                    .join('; '),
                },
              });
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
                  // 보안 M2: 레이트 리밋 신원 해결 (예: 팀 id) — 첫 submit 1회,
                  // 연결당 캐시. 실패는 폴백(identity = auth.teamId/userId)으로 graceful.
                  const rlIdentity = opts.resolveRateLimitIdentity
                    ? await opts.resolveRateLimitIdentity(auth.userId, connEventSlug).catch(() => null)
                    : null;
                  connEventInfo = { id, submissionsPerMin: limit, rateLimitIdentity: rlIdentity };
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
                // 키 스키마 `rl:{eventId}:{신원}:submits` — 신원 우선순위 (보안 M2):
                // resolveRateLimitIdentity 결과(예: 팀 id — REST의
                // `rl:{event.id}:{team.id}:submits`와 같은 quota 버킷 공유) >
                // auth.teamId 클레임 > auth.userId 폴백
                const identity = connEventInfo.rateLimitIdentity ?? auth.teamId ?? auth.userId;
                const rlKey = `rl:${connEventInfo.id ?? connEventSlug}:${identity}:submits`;
                // H2: REST 라우트와 동일한 공통 레이트 리밋 헬퍼 (INCR+EXPIRE NX
                // 60초 창 판정) — WS submit은 6번째 중복 제거 지점이다.
                const rl = await rateLimitHit(
                  opts.redis,
                  rlKey,
                  connEventInfo.submissionsPerMin,
                );
                if (!rl.allowed) {
                  send({
                    type: 'ack',
                    requestId,
                    ok: false,
                    error: {
                      code: 'rate_limited',
                      message: `submit rate limit exceeded (max ${connEventInfo.submissionsPerMin}/min, retry after ${rl.retryAfterSec}s)`,
                    },
                  });
                  return;
                }

                // 검증된 스키마 산출물 전달 (미지정 키 제거 등 zod 정규화 형태)
                const result = await opts.onSubmit(
                  connEventSlug,
                  challengeSlug,
                  parsedSubmission.data,
                  auth,
                );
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