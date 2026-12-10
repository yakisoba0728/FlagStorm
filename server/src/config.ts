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
  /** 세션 토큰 HMAC 서명 키 */
  SESSION_SECRET: z.string().min(16),
  /** 이벤트별 플래그 HMAC 시크릿의 기본값 (dynamic_hmac 플래그 검증용) */
  EVENT_FLAG_SECRET: z.string().min(16),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

/**
 * process.env(또는 주입된 env)로부터 검증된 설정을 반환한다.
 * 검증 실패 시 zod 에러와 함께 throw — 기동 시점에 실패를 드러낸다.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return ConfigSchema.parse(env);
}