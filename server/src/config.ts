/**
 * 환경 설정 — zod로 검증된 typed config (NFR-6: 비밀은 환경 변수로).
 */
import { z } from 'zod';

const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  /** PostgreSQL 커넥션 풀 최대 크기 (기본 10 — 부하 테스트/배포 튜닝용) */
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  /** 세션 토큰 HMAC 서명 키 */
  SESSION_SECRET: z.string().min(16),
  /** 이벤트별 플래그 HMAC 시크릿의 기본값 (dynamic_hmac 플래그 검증용) */
  EVENT_FLAG_SECRET: z.string().min(16),
  /** CORS 허용 출처 (쉼표 구분 목록). 기본값: 개발용 Vite 포트 */
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((s) =>
      s
        .split(',')
        .map((o) => o.trim())
        .filter((o) => o.length > 0),
    ),
  /** 세션 쿠키 Secure 플래그 명시적 재정의. 미설정 시 NODE_ENV=production이면 true */
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  /** 전역 레이트 리밋 — IP당 최대 요청 수 (부하 테스트/배포 튜닝용, 기본 300) */
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  /** 전역 레이트 리밋 시간 창(초) (기본 60) */
  RATE_LIMIT_WINDOW_SEC: z.coerce.number().int().positive().default(60),
  /**
   * 인스턴스 헬스 프로브 대상 호스트 (H-4). DockerProvider가 노출하는
   * 엔드포인트의 호스트 부분이다. 배포 토폴로지(서버가 compose 브리지의 별도
   * 컨테이너)에서는 팀 컨테이너에 도달 가능한 호스트/IP를 지정해야 한다 —
   * 기본 'localhost'는 서버 자기 루프백을 가리켜 sibling 컨테이너 프로브가
   * 항상 실패한다 (전 서비스 영구 down). 단독 호스트 배포에서는 기본값으로 충분.
   */
  INSTANCE_PROBE_HOST: z.string().min(1).default('localhost'),
  /**
   * 이미지 레지스트리 allowlist (FLAGSTORM_ALLOWED_REGISTRIES, 쉼표 구분).
   * 미지정 = 구문 검증(IMAGE_REF_PATTERN)만 + Docker Hub 암시적 허용 —
   * 레지스트리 호스트 제한은 운영 정책으로 강제하는 옵션 (SSRF 강화,
   * operations.md §2.2). 예: 'ghcr.io,registry.internal:5000'
   */
  FLAGSTORM_ALLOWED_REGISTRIES: z.string().optional(),
  /**
   * 신뢰할 프록시 hop (TRUST_PROXY) — 쉼표 구분 목록 ('loopback',
   * 'linklocal', 'uniquelocal' 등 이름 루프백 또는 CIDR) 또는 'true'
   * (모든 hop 신뢰). 기본값은 로컬/사설 범위만 신뢰 — Caddy 등 로컬
   * 프록시 뒤에서는 XFF를 신뢰하되, 직접 노출 배포에서 클라이언트가
   * XFF를 위조해 per-IP 레이트 리밋 키를 회전시키는 것을 차단한다.
   */
  TRUST_PROXY: z
    .string()
    .default('loopback,linklocal,uniquelocal')
    .transform((s) => {
      const trimmed = s.trim();
      if (trimmed.toLowerCase() === 'true') return true;
      return trimmed
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x.length > 0);
    }),
  /**
   * 가입 라우트 레이트 리밋 (REGISTER_RATE_LIMIT, 분당/IP). 기본 60 —
   * 부하 테스트에서는 대량 등록 처리를 위해 상향한다 (예: 1200).
   */
  REGISTER_RATE_LIMIT: z.coerce.number().int().positive().default(60),
});

export type AppConfig = z.output<typeof ConfigSchema> & {
  /**COOKIE_SECURE 미설정 시 NODE_ENV 기반 기본값으로 해석된 값 */
  cookieSecure: boolean;
};

/**
 * process.env(또는 주입된 env)로부터 검증된 설정을 반환한다.
 * 검증 실패 시 zod 에러와 함께 throw — 기동 시점에 실패를 드러낸다.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = ConfigSchema.parse(env);
  return {
    ...parsed,
    cookieSecure: parsed.COOKIE_SECURE ?? parsed.NODE_ENV === 'production',
  };
}