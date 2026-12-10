import { describe, it, expect } from 'vitest';
import {
  mergeEventConfig,
  deepMergeConfig,
  DEFAULT_EVENT_CONFIG,
  type EventConfig,
} from '../src/types.js';

describe('mergeEventConfig — fail-open 방지 (보안 검토 픽스)', () => {
  it('빈 입력은 완전한 기본 설정을 반환한다', () => {
    const cfg = mergeEventConfig();
    expect(cfg.teamPlay).toBe('team');
    expect(cfg.jeopardy?.flagNormalization).toEqual({ trim: true, caseInsensitive: false });
    expect(cfg.attackDefense?.instanceTtl).toEqual({ idleStopMin: 30, destroyHr: 4 });
    expect(cfg.koth?.captureToken).toEqual({ enabled: false, ttlSec: 300, bonus: 50 });
    expect(cfg.rateLimits.submissionsPerMinPerTeam).toBe(60);
  });

  it('중첩 필드 일부만 override해도 필수 하위 필드가 유실되지 않는다', () => {
    // 부분 override: flagNormalization의 trim만 지정
    const cfg = mergeEventConfig({
      jeopardy: { flagNormalization: { trim: false } },
    });
    expect(cfg.jeopardy?.flagNormalization).toEqual({ trim: false, caseInsensitive: false });
  });

  it('중첩 객체 부분 override — instanceTtl 일부만 지정', () => {
    const cfg = mergeEventConfig({
      attackDefense: { instanceTtl: { idleStopMin: 15 } },
    });
    expect(cfg.attackDefense?.instanceTtl).toEqual({ idleStopMin: 15, destroyHr: 4 });
  });

  it('스칼라 override는 정상 적용되고 기본값은 유지된다', () => {
    const cfg = mergeEventConfig({
      teamPlay: 'individual',
      koth: { holdRatePerSec: 5 },
    });
    expect(cfg.teamPlay).toBe('individual');
    expect(cfg.koth?.holdRatePerSec).toBe(5);
    expect(cfg.koth?.captureToken).toEqual(DEFAULT_EVENT_CONFIG.koth!.captureToken);
  });

  it('기본 설정 객체를 변경하지 않는다 (불변성)', () => {
    const before = JSON.parse(JSON.stringify(DEFAULT_EVENT_CONFIG));
    mergeEventConfig({ jeopardy: { firstBloodBonus: 999 } });
    expect(DEFAULT_EVENT_CONFIG).toEqual(before);
  });
});

describe('deepMergeConfig', () => {
  it('재귀 병합', () => {
    const base = { a: 1, nested: { x: 1, y: 2 }, arr: [1, 2] };
    const result = deepMergeConfig(base, { nested: { y: 5 }, arr: [3] });
    expect(result).toEqual({ a: 1, nested: { x: 1, y: 5 }, arr: [3] });
  });

  it('undefined 값은 기본값 유지', () => {
    const result = deepMergeConfig({ a: 1, b: 2 }, { a: undefined });
    expect(result.a).toBe(1);
  });

  it('배열은 치환 (병합 아님)', () => {
    const result = deepMergeConfig({ arr: [1, 2, 3] }, { arr: [9] });
    expect(result.arr).toEqual([9]);
  });

  it('override 없어도 새 객체 반환 (기본값 alias 방지 — 보안 픽스)', () => {
    const base = { a: 1, nested: { x: 1 } };
    const result = deepMergeConfig(base);
    expect(result).toStrictEqual(base);
    expect(result).not.toBe(base); // alias 아님
    expect(result.nested).not.toBe(base.nested); // 깊은 복사
  });
});
describe('보안 검토 픽스 검증', () => {
  it('프로토타입 오염 키 무시 (__proto__, constructor, prototype)', () => {
    const malicious = JSON.parse('{"__proto__": {"polluted": "yes"}, "constructor": {"bad": 1}, "teamPlay": "both"}');
    const cfg = mergeEventConfig(malicious);
    expect((cfg as any).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(cfg, 'polluted')).toBe(false);
    expect(({} as any).polluted).toBeUndefined(); // 프로토타입 오염 없음
    expect(cfg.teamPlay).toBe('both'); // 정상 필드는 적용됨
  });

  it('반환값은 기본값과 alias하지 않는다 (구조 변경 가능)', () => {
    const cfg = mergeEventConfig();
    cfg.jeopardy!.flagNormalization.trim = false;
    cfg.attackDefense!.instanceTtl.idleStopMin = 999;
    expect(DEFAULT_EVENT_CONFIG.jeopardy!.flagNormalization.trim).toBe(true);
    expect(DEFAULT_EVENT_CONFIG.attackDefense!.instanceTtl.idleStopMin).toBe(30);
  });

  it('런타임 검증 — 범위 밖 값 거부', () => {
    expect(() => mergeEventConfig({ rateLimits: { submissionsPerMinPerTeam: -5 } })).toThrow();
    expect(() => mergeEventConfig({ rateLimits: { submissionsPerMinPerTeam: 999999 } })).toThrow();
    expect(() => mergeEventConfig({ teamPlay: 'bogus' as any })).toThrow();
    expect(() =>
      mergeEventConfig({ attackDefense: { checkIntervalSec: 1 } }), // 최소 5
    ).toThrow();
    expect(() =>
      mergeEventConfig({ koth: { captureToken: { ttlSec: 5 } } }), // 최소 10
    ).toThrow();
  });

  it('런타임 검증 — 경계값 허용', () => {
    expect(() =>
      mergeEventConfig({
        rateLimits: { submissionsPerMinPerTeam: 1 },
        attackDefense: { checkIntervalSec: 5, defenseRatePerSec: 1 },
        koth: { holdRatePerSec: 1, captureToken: { ttlSec: 10 } },
      }),
    ).not.toThrow();
  });
});
