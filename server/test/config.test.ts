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

  it('CORS_ORIGINS — 기본값은 개발용 Vite 출처, 쉼표 목록 파싱', () => {
    const cfg = loadConfig({ ...BASE_ENV });
    expect(cfg.CORS_ORIGINS).toEqual(['http://localhost:5173']);

    const multi = loadConfig({
      ...BASE_ENV,
      CORS_ORIGINS: 'http://a.test, http://b.test ,http://c.test',
    });
    expect(multi.CORS_ORIGINS).toEqual([
      'http://a.test',
      'http://b.test',
      'http://c.test',
    ]);
  });

  it('DB_POOL_MAX — 기본값 10, 문자열 강제 변환', () => {
    expect(loadConfig({ ...BASE_ENV }).DB_POOL_MAX).toBe(10);
    expect(loadConfig({ ...BASE_ENV, DB_POOL_MAX: '25' }).DB_POOL_MAX).toBe(25);
    expect(() =>
      loadConfig({ ...BASE_ENV, DB_POOL_MAX: '0' }),
    ).toThrow();
  });

  it('COOKIE_SECURE — NODE_ENV 기반 기본값 + 명시적 오버라이드', () => {
    // 개발 기본: false
    expect(loadConfig({ ...BASE_ENV }).cookieSecure).toBe(false);
    // 프로덕션 기본: true
    expect(
      loadConfig({ ...BASE_ENV, NODE_ENV: 'production' }).cookieSecure,
    ).toBe(true);
    // 명시적 오버라이드 (프로덕션에서도 false 허용)
    expect(
      loadConfig({ ...BASE_ENV, NODE_ENV: 'production', COOKIE_SECURE: 'false' })
        .cookieSecure,
    ).toBe(false);
    // 개발에서도 true 허용
    expect(
      loadConfig({ ...BASE_ENV, COOKIE_SECURE: 'true' }).cookieSecure,
    ).toBe(true);
  });

  it('TRUST_PROXY — 기본값은 로컬/사설 hop 목록, 쉼표 목록·"true" 파싱', () => {
    // 기본값: 로컬/사설 이름 루프백 (직접 노출 시 XFF 위조로 레이트 리밋
    // 키 회귀 방지 — 보안 리뷰 지적)
    expect(loadConfig({ ...BASE_ENV }).TRUST_PROXY).toEqual([
      'loopback',
      'linklocal',
      'uniquelocal',
    ]);
    // 쉼표 구분 커스텀 목록 (CIDR 혼용) + 공백 트리밍
    expect(
      loadConfig({ ...BASE_ENV, TRUST_PROXY: '10.0.0.0/8, 172.16.0.0/12 ' })
        .TRUST_PROXY,
    ).toEqual(['10.0.0.0/8', '172.16.0.0/12']);
    // "true" (대소문자 무시) → 모든 hop 신뢰
    expect(loadConfig({ ...BASE_ENV, TRUST_PROXY: 'TRUE' }).TRUST_PROXY).toBe(
      true,
    );
  });
});