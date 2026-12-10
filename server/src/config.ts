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