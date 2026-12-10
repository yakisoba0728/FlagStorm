/**
 * config.ts 순수 단위 테스트 — 기본값/강제 캐스팅/검증 실패.
 */
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const BASE_ENV = {
  DATABASE_URL: 'postgres://flagstorm:flagstorm@localhost:5433/flagstorm',
  REDIS_URL: 'redis://localhost:6380',
  SESSION_SECRET: 'session-secret-0123456789',
  EVENT_FLAG_SECRET: 'event-flag-secret-0123456789',
};

describe('loadConfig', () => {
  it('기본값을 적용한다 (PORT 3000, HOST 0.0.0.0, NODE_ENV development)', () => {
    const cfg = loadConfig({ ...BASE_ENV });
    expect(cfg.PORT).toBe(3000);
    expect(cfg.HOST).toBe('0.0.0.0');
    expect(cfg.NODE_ENV).toBe('development');
    expect(cfg.DATABASE_URL).toBe(BASE_ENV.DATABASE_URL);
    expect(cfg.REDIS_URL).toBe(BASE_ENV.REDIS_URL);
  });

  it('문자열 PORT를 숫자로 강제 변환한다', () => {
    const cfg = loadConfig({ ...BASE_ENV, PORT: '8080' });
    expect(cfg.PORT).toBe(8080);
  });

  it('유효한 NODE_ENV 값을 받아들인다', () => {
    for (const env of ['development', 'test', 'production'] as const) {
      const cfg = loadConfig({ ...BASE_ENV, NODE_ENV: env });
      expect(cfg.NODE_ENV).toBe(env);
    }
  });

  it('필수 값이 없으면 throw한다', () => {
    expect(() => loadConfig({})).toThrow();
    expect(() =>
      loadConfig({ ...BASE_ENV, SESSION_SECRET: undefined }),
    ).toThrow();
    expect(() =>
      loadConfig({ ...BASE_ENV, EVENT_FLAG_SECRET: undefined }),
    ).toThrow();
  });

  it('비밀값이 너무 짧으면 throw한다 (최소 16자)', () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, SESSION_SECRET: 'short' }),
    ).toThrow();
    expect(() =>
      loadConfig({ ...BASE_ENV, EVENT_FLAG_SECRET: 'short' }),
    ).toThrow();
  });

  it('알 수 없는 NODE_ENV는 throw한다', () => {
    expect(() => loadConfig({ ...BASE_ENV, NODE_ENV: 'staging' })).toThrow();
  });
});