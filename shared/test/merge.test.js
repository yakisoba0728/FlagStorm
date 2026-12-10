import { describe, it, expect } from 'vitest';
import { mergeEventConfig, deepMergeConfig, DEFAULT_EVENT_CONFIG, } from '../src/types.js';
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
        expect(cfg.koth?.captureToken).toEqual(DEFAULT_EVENT_CONFIG.koth.captureToken);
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
    it('override 없으면 base 반환', () => {
        const base = { a: 1 };
        expect(deepMergeConfig(base)).toBe(base);
    });
});
//# sourceMappingURL=merge.test.js.map