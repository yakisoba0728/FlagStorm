/**
 * FlagStorm 서버 앱 팩토리 (ADR-003: Fastify 5).
 *
 * buildApp(deps, options) — 의존성 주입 팩토리: Stream B(원장/엔진)·Stream C(리얼타임)
 * 모듈을 테스트에서는 fake로 교체하고, 프로덕션에서는 실제 구현체를 주입한다.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import sensible from '@fastify/sensible';
import { STATUS_CODES as HTTP_STATUS_TEXT } from 'node:http';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type {
  ChallengeConfig,
  FlagConfig,
  ScoringEvent,
  ScoringRule,
} from '@flagstorm/shared';
import type { Db } from './db/client.js';
import type { ScoringEventDraft } from './ledger/types.js';
import type {
  JeopardySolveInput,
  RuleEvaluationResult,
  RuleTriggerContext,
} from './engines/types.js';
import type {
  LeaderboardService,
  RealtimePublisher,
} from './realtime/types.js';
import { authRoutes, registerAuth } from './api/auth.js';
import { eventRoutes } from './api/events.js';
import { teamRoutes } from './api/teams.js';
import { challengeRoutes } from './api/challenges.js';
import { submissionRoutes } from './api/submissions.js';
import { announcementRoutes } from './api/announcements.js';
import { servicesRoutes } from './api/services.js';
import { hillsRoutes } from './api/hills.js';
import { phasesRoutes } from './api/phases.js';
import { rulesRoutes } from './api/rules.js';
import { rangesRoutes } from './api/ranges.js';
import { trainingRoutes } from './api/training.js';
// 운영자 도구 + 관측성 (최종 제품 리뷰 MUST/SHOULD — server-ops-backend)
import { adminRoutes } from './api/admin.js';
import { auditRoutes } from './api/audit.js';
import { backupRoutes } from './api/backup.js';
import { importRoutes } from './api/import.js';
import { statsRoutes } from './api/stats.js';
import { registerMetrics } from './api/metrics.js';
import type { InstanceManager, RunnerProvider } from './providers/index.js';

/**
 * Jeopardy 엔진 소비 계약 (Stream B 구현체이므로 이 인터페이스를 만족해야 한다).
 * engines/types.ts의 공통 계약(ScoringEngine, JeopardySolveInput) 위에
 * Stream A 제출 플로우가 필요로 하는 두 메서드를 명시한 것이다.
 */
export interface JeopardyEngineLike {
  /**
   * 이벤트 설정의 정규화(trim/caseInsensitive)를 적용해 플래그를 검증한다.
   * dynamic_hmac 플래그는 eventSecret으로 HMAC(teamSlug:challengeSlug)를
   * 계산해 비교한다.
   */
  validateFlag(input: {
    flag: FlagConfig;
    submitted: string;
    normalization: { trim: boolean; caseInsensitive: boolean };
    teamSlug: string;
    challengeSlug: string;
    eventSecret: string;
  }): { correct: boolean; normalized: string };
  /** 정답 제출 시 채점 이벤트 초안 목록을 계산한다 (순수 — 영속화는 호출자 책임). */
  computeSolveEvents(input: JeopardySolveInput): Promise<ScoringEventDraft[]>;
}

/**
 * 선언적 규칙 오버레이 평가기 (Stream B 구현).
 * 규칙 목록과 트리거 컨텍스트를 받아 채점 이벤트 초안/알림을 반환한다.
 */
export type RulesEvaluator = (
  rules: ScoringRule[],
  trigger: RuleTriggerContext,
) => RuleEvaluationResult | Promise<RuleEvaluationResult>;

/** 채점 원장 저장소 소비 계약 (Stream B의 LedgerStore가 만족) */
export interface LedgerStoreLike {
  /** 초안 목록을 멱등 append (idempotencyKey 기준 중복 무시) 후 영속된 이벤트를 반환 */
  append(drafts: ScoringEventDraft[]): Promise<ScoringEvent[]>;
}

/** buildApp에 주입되는 교체 가능 의존성 */
export interface AppDeps {
  db: Db;
  redis: Redis;
  ledger: LedgerStoreLike;
  jeopardyEngine: JeopardyEngineLike;
  rulesEvaluator: RulesEvaluator;
  publisher: RealtimePublisher;
  leaderboard: LeaderboardService;
  /**
   * A&D 인스턴스 수명주기 매니저 (선택 — M2). servicesRoutes가 소비한다:
   * 프로덕션은 index.ts에서 InstanceManager(DockerProvider +
   * drizzleInstanceStore)를 주입하고, 테스트는 fake 프로바이더 기반 매니저를
   * 주입한다. 미지정 시 서비스 행만 관리한다 (인스턴스 지연 생성 생략).
   */
  instanceManager?: InstanceManager;
  /**
   * 선택적 프로바이더 참조 (M5). rangesRoutes가 스냅샷/엔드포인트 조회에
   * 소비한다 (SnapshotCapableProvider — snapshotInstance 미구현 프로바이더는
   * 메타데이터 전용 스냅샷으로 폴백). 미지정 시 라우트는 행만 관리한다.
   */
  provider?: RunnerProvider;
  /**
   * 이벤트가 live/scoring으로 전이될 때 호출되는 선택적 훅 (ADR-004 내구성).
   * index.ts는 리더보드 원장 복원 + 스냅샷 스케줄러 등록에 사용한다.
   */
  onEventWentLive?: (eventId: string) => void | Promise<void>;
  /**
   * 선택적 준비 상태 검사 — /readyz가 db/redis 외에 these을 게이트한다
   * (스케일아웃: 마이그레이션 적용, 활성 이벤트 리더보드 복원 완료 등).
   * 하나라도 false 또는 예외면 503 — 기동 중 레플리카로 트래픽이
   * 라우팅되는 것을 막는다 (성능/부하 리뷰 readyz 깊이 발견).
   */
  readinessChecks?: Array<{ name: string; check: () => Promise<boolean> }>;
}

/** 앱 동작 설정 (환경 변수에서 로드되어 전달된다) */
export interface AppOptions {
  /** 세션 토큰 HMAC 서명 키 (SESSION_SECRET) */
  sessionSecret: string;
  /** dynamic_hmac 플래그 검증용 이벤트 시크릿 (EVENT_FLAG_SECRET) */
  eventFlagSecret: string;
  /** 세션 쿠키 Secure 플래그 (HTTPS 배포 시 true) */
  cookieSecure?: boolean;
  /**
   * CORS 허용 출처 목록 (CORS_ORIGINS). credentials: true와 함께 사용되며
   * 목록에 없는 출처에는 CORS 헤더를 붙이지 않는다.
   * 기본값: 개발용 Vite 출처.
   */
  corsOrigins?: string[];
  /** 전역 레이트 리밋 최대 요청 수 (기본 300/분 — 부하 테스트·배포 튜닝용) */
  rateLimitMax?: number;
  /** 전역 레이트 리밋 시간 창(초) (기본 60) */
  rateLimitWindowSec?: number;
  /** pino 로그 레벨 (기본 'info'; 테스트는 'silent') */
  logLevel?: string;
  /**
   * 신뢰할 프록시 hop (TRUST_PROXY). boolean 또는 이름 루프백/CIDR 문자열
   * 배열. 미지정 시 ['loopback', 'linklocal', 'uniquelocal'] — 로컬/사설
   * 프록시(Caddy 등)의 X-Forwarded-For만 신뢰하고, 직접 노출 배포에서
   * XFF 위조로 per-IP 레이트 리밋이 우회되는 것을 방지한다.
   * 공인 IP 프록시(예: Cloudflare, 공개 IP 클라우드 LB) 뒤 배포에서는
   * 프록시 CIDR을 TRUST_PROXY에 명시해야 한다 — 미포함 시 전 트래픽이
   * 프록시 단일 IP로 집계돼 per-IP 레이트 리밋이 공유 버킷으로 붕괴한다
   * (예: Cloudflare — '104.16.0.0/13,104.24.0.0/14,172.64.0.0/13,131.0.72.0/22').
   */
  trustProxy?: boolean | string[];
  /** 가입 라우트 레이트 리밋 (분당/IP — 기본 60, 부하 테스트 시 상향) */
  registerRateLimit?: number;
}

/** corsOrigins 미지정 시 기본 허용 출처 (개발용) */
export const DEFAULT_CORS_ORIGINS = ['http://localhost:5173'];

/**
 * ChallengeConfig 기본값 채움 — 문제 설정 Partial을 완전한 형태로 정규화.
 * 기본 플래그는 비어있지 않은 static 값 (약한 기본값 방지 — 생성 시 검증과 동일 규칙).
 */
export function withChallengeConfigDefaults(
  partial?: Partial<ChallengeConfig>,
): ChallengeConfig {
  return {
    flag: partial?.flag ?? { type: 'static', value: 'FLAGSTORM{changeme}' },
    hints: partial?.hints ?? [],
    unlock: partial?.unlock ?? { type: 'immediate' },
    ...(partial?.firstBloodBonus !== undefined
      ? { firstBloodBonus: partial.firstBloodBonus }
      : {}),
    ...(partial?.decay !== undefined ? { decay: partial.decay } : {}),
  };
}

export function buildApp(deps: AppDeps, options: AppOptions): FastifyInstance {
  const app = Fastify({
    // 구조화 JSON 로깅 (pino 기본 출력 = JSON 라인, NFR-7)
    logger: { level: options.logLevel ?? 'info' },
    // 리버스 프록시(Caddy 등) 뒤에서 X-Forwarded-For를 신뢰해 request.ip를
    // 실제 클라이언트 IP로 해석한다 — 없으면 프록시 뒤 전 트래픽이 프록시
    // IP 단일 클라이언트로 집계돼 per-IP 레이트 리밋이 무력화된다.
    // 기본값은 로컬/사설 hop만 신뢰 (직접 노출 시 XFF 위조로 레이트 리밋
    // 키를 회전시키는 것 차단 — TRUST_PROXY로 배포별 조정).
    trustProxy: options.trustProxy ?? ['loopback', 'linklocal', 'uniquelocal'],
  });

  // ── 플러그인 ────────────────────────────────────────────
  // 허용 출처 목록만 자격증명(cookies)과 함께 허용 — 모든 출처 허용은 금지
  app.register(cors, {
    origin: options.corsOrigins ?? DEFAULT_CORS_ORIGINS,
    credentials: true,
  });
  app.register(cookie);
  // 전역 기본 레이트 리밋 (세부 제출 한도는 이벤트 설정 기반 — submissions.ts)
  app.register(rateLimit, {
    max: options.rateLimitMax ?? 300,
    timeWindow: `${options.rateLimitWindowSec ?? 60} second`,
  });
  app.register(sensible);

  // ── 오류 본문 계약 (review-contracts) ────────────────────
  // 웹 클라이언트(web/src/api/client.ts)는 오류 본문에서 {code, message}를
  // 기대하고, 없으면 STATUS_FALLBACK_CODES로 폴백한다. sensible/Fastify
  // 기본 직렬화({statusCode, error, message})에는 code가 없으므로 아래
  // 핸들러가 기본 필드를 보존하면서 시맨틱 code를 추가한다.
  const ERROR_CODES: Record<number, string> = {
    400: 'bad_request',
    401: 'unauthorized',
    403: 'forbidden',
    404: 'not_found',
    409: 'conflict',
    422: 'validation_error',
    429: 'rate_limited',
    500: 'internal_error',
    502: 'bad_gateway',
    503: 'service_unavailable',
  };
  const errorBody = (statusCode: number, message: string) => ({
    statusCode,
    error: HTTP_STATUS_TEXT[statusCode] ?? 'Error',
    message,
    code: ERROR_CODES[statusCode] ?? `http_${statusCode}`,
  });

  app.setErrorHandler((error, request, reply) => {
    const raw = (error as { statusCode?: unknown }).statusCode;
    const statusCode =
      typeof raw === 'number' && raw >= 400 && raw <= 599 ? raw : 500;
    if (statusCode >= 500) request.log.error(error);
    const message =
      error instanceof Error && error.message ? error.message : 'Internal Server Error';
    reply.code(statusCode).send(errorBody(statusCode, message));
  });

  app.setNotFoundHandler((request, reply) => {
    reply
      .code(404)
      .send(errorBody(404, `Route ${request.method}:${request.url} not found`));
  });

  // ── 보안 헤더 (NFR-6) ──────────────────────────────────
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('Content-Security-Policy', "default-src 'self'");
    // HSTS는 HTTPS 배포 시에만 의미가 있지만 API 응답에 붙어도 무해하다.
    reply.header('Strict-Transport-Security', 'max-age=63078400; includeSubDomains');
  });

  // ── 헬스체크 (NFR-7) ────────────────────────────────────
  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (_req, reply) => {
    // 스케일아웃 준비 게이트 (성능/부하 리뷰): db/redis + 선택적 준비 검사
    // (마이그레이션 적용, 활성 이벤트 리더보드 복원 등). 하나라도 실패면
    // 503 — 기동 중 레플리카로 트래픽이 라우팅되는 것을 막는다.
    const extra = deps.readinessChecks ?? [];
    const results = await Promise.all([
      deps.db.execute(sql`SELECT 1`).then(() => true).catch(() => false),
      deps.redis.ping().then(() => true).catch(() => false),
      ...extra.map(async (c) => {
        try {
          return await c.check();
        } catch {
          return false;
        }
      }),
    ]);
    const names = ['db', 'redis', ...extra.map((c) => c.name)];
    const checks = Object.fromEntries(
      names.map((n, i) => [n, results[i] ? 'ok' : 'fail']),
    );
    const ok = results.every(Boolean);
    const body = { status: ok ? 'ok' : 'unavailable', checks };
    return ok ? body : reply.code(503).send(body);
  });

  // ── 인증 + 라우트 ──────────────────────────────────────
  registerAuth(app, { sessionSecret: options.sessionSecret, db: deps.db });

  app.register(authRoutes(deps, options), { prefix: '/api' });
  app.register(eventRoutes(deps, options), { prefix: '/api' });
  app.register(teamRoutes(deps, options), { prefix: '/api' });
  app.register(challengeRoutes(deps, options), { prefix: '/api' });
  app.register(submissionRoutes(deps, options), { prefix: '/api' });
  app.register(announcementRoutes(deps, options), { prefix: '/api' });
  // M2 (Attack & Defense) / M3 (King of the Hill) — 이벤트 스코프 모드 라우트
  app.register(servicesRoutes(deps), { prefix: '/api' });
  app.register(hillsRoutes(deps, options), { prefix: '/api' });
  // M4 (하이브리드 페이즈 / 선언적 채점 규칙) 라우트 — 등록은 buildApp이 담당한다
  // (테스트는 registerPhasesRoutes/registerRulesRoutes 편의 래퍼 사용 가능)
  app.register(phasesRoutes(deps, options), { prefix: '/api' });
  app.register(rulesRoutes(deps, options), { prefix: '/api' });
  // M5 (사이버 레인지 / 트레이닝) 라우트 — RangesDeps의 선택 의존
  // (instanceManager/provider)은 index.ts가 deps에 주입한다. 미주입 시
  // 라우트는 행만 관리하는 축소 모드로 동작한다.
  app.register(rangesRoutes(deps), { prefix: '/api' });
  app.register(trainingRoutes(deps), { prefix: '/api' });
  // 운영자 도구 (MUST #3/#4, SHOULD #5/#7/#8/#11) — 역할 승격/수동 점수
  // 조정, 감사 로그 조회, 백업/복구, JSON import, 통계 대시보드
  app.register(adminRoutes(deps), { prefix: '/api' });
  app.register(auditRoutes(deps), { prefix: '/api' });
  app.register(backupRoutes(deps), { prefix: '/api' });
  app.register(importRoutes(deps), { prefix: '/api' });
  app.register(statsRoutes(deps), { prefix: '/api' });

  // NFR-7 관측성 — Prometheus /metrics (비인증, 문서화된 결정 — metrics.ts)
  // + HTTP 히스토그램/카운터 훅 (라우트 등록과 무관하게 전역 적용)
  registerMetrics(app, deps.db);

  return app;
}