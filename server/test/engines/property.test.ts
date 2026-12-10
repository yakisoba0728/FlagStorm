/**
 * 엔진 속성 테스트 (fast-check):
 * - P2: normalizeFlag 멱등성 — normalize(normalize(x)) === normalize(x)
 * - P3: evaluateRules 멱등 키 결정성 — 같은 입력 → 동일 키/동일 결과
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { RuleEffect, ScoringRule } from '@flagstorm/shared';
import { normalizeFlag, validateFlag } from '../../src/engines/jeopardy.js';
import { evaluateRules } from '../../src/engines/rules.js';
import type { RuleTriggerContext } from '../../src/engines/types.js';

const normArb = fc.record({
  trim: fc.boolean(),
  caseInsensitive: fc.boolean(),
});

describe('P2: normalizeFlag 멱등성', () => {
  it('normalize(normalize(x)) === normalize(x) for any payload and norm config', () => {
    fc.assert(
      fc.property(fc.string(), normArb, (payload, norm) => {
        const once = normalizeFlag(payload, norm);
        const twice = normalizeFlag(once, norm);
        expect(twice).toBe(once);
      }),
      { numRuns: 300 },
    );
  });

  it('normalized output satisfies the norm contract', () => {
    fc.assert(
      fc.property(fc.string(), normArb, (payload, norm) => {
        const out = normalizeFlag(payload, norm);
        if (norm.trim) {
          expect(out).toBe(out.trim());
        }
        if (norm.caseInsensitive) {
          expect(out).toBe(out.toLowerCase());
        }
      }),
      { numRuns: 300 },
    );
  });
});

// ── P3: evaluateRules 결정성 ───────────────────────────

const effectArb: fc.Arbitrary<RuleEffect> = fc.oneof(
  fc.record({ type: fc.constant('add_points' as const), points: fc.integer({ min: -500, max: 500 }) }),
  fc.record({
    type: fc.constant('multiply' as const),
    factor: fc.double({ min: 0.1, max: 5, noNaN: true }),
    applyTo: fc.constantFrom('submission' as const, 'team_total' as const),
  }),
  fc.record({
    type: fc.constant('set_bonus' as const),
    bonus: fc.stringOf(fc.constantFrom('a', 'b', 'c', '-'), { minLength: 1, maxLength: 8 }),
    points: fc.integer({ min: 0, max: 500 }),
  }),
  fc.record({
    type: fc.constant('decay_apply' as const),
    decay: fc.constant({ type: 'linear' as const, params: { pointsPerHour: 5 } }),
  }),
  fc.record({
    type: fc.constant('notify' as const),
    channel: fc.constantFrom('feed' as const, 'announcement' as const),
    message: fc.string({ minLength: 0, maxLength: 40 }),
  }),
);

const ruleArb: fc.Arbitrary<ScoringRule> = fc.record({
  id: fc.stringOf(fc.constantFrom('r', '1', '2', '-'), { minLength: 1, maxLength: 6 }),
  name: fc.string({ minLength: 1, maxLength: 20 }),
  enabled: fc.boolean(),
  trigger: fc.constantFrom(
    'flag_submitted' as const,
    'service_check_ok' as const,
    'hill_captured' as const,
    'manual' as const,
  ),
  conditions: fc.array(
    fc.oneof(
      fc.record({
        field: fc.constant('category' as const),
        op: fc.constant('eq' as const),
        value: fc.constantFrom('web', 'pwn', 'crypto'),
      }),
      fc.record({
        field: fc.constant('points' as const),
        op: fc.constantFrom('gte' as const, 'lte' as const, 'eq' as const),
        value: fc.integer({ min: 0, max: 1000 }),
      }),
      fc.record({
        field: fc.constant('count' as const),
        op: fc.constant('gte' as const),
        value: fc.integer({ min: 0, max: 100 }),
      }),
    ),
    { maxLength: 3 },
  ),
  effects: fc.array(effectArb, { minLength: 1, maxLength: 3 }),
  version: fc.integer({ min: 1, max: 100 }),
});

const contextArb: fc.Arbitrary<RuleTriggerContext> = fc.record({
  trigger: fc.constant('flag_submitted' as const),
  subject: fc.record({
    eventId: fc.uuid(),
    teamId: fc.option(fc.uuid(), { nil: undefined }),
    uniqueRef: fc.uuid(),
    category: fc.constantFrom('web', 'pwn', 'crypto', 'misc'),
    points: fc.integer({ min: 0, max: 1000 }),
    count: fc.integer({ min: 0, max: 50 }),
  }),
  context: fc.option(
    fc.record({
      startsAt: fc.date({ min: new Date('2026-01-01T00:00:00Z'), max: new Date('2026-12-31T00:00:00Z') }),
      now: fc.date({ min: new Date('2026-01-01T00:00:00Z'), max: new Date('2026-12-31T00:00:00Z') }),
    }),
    { nil: undefined },
  ),
});

describe('P3: evaluateRules 멱등 키 결정성', () => {
  it('same input evaluated twice → identical events (keys + deltas) and notifications', () => {
    fc.assert(
      fc.property(fc.array(ruleArb, { maxLength: 5 }), contextArb, (rules, trigger) => {
        const first = evaluateRules(rules, trigger);
        const second = evaluateRules(rules, trigger);
        expect(second).toEqual(first);
        // 키가 결정적임을 명시적으로도 확인
        expect(second.events.map((e) => e.idempotencyKey)).toEqual(
          first.events.map((e) => e.idempotencyKey),
        );
      }),
      { numRuns: 200 },
    );
  });

  it('all emitted scoring events are RULE_EFFECT from source rule with deterministic key shape', () => {
    fc.assert(
      fc.property(fc.array(ruleArb, { maxLength: 5 }), contextArb, (rules, trigger) => {
        const { events } = evaluateRules(rules, trigger);
        for (const event of events) {
          expect(event.type).toBe('RULE_EFFECT');
          expect(event.source).toBe('rule');
          expect(event.idempotencyKey).toMatch(/^rule:[^:]+:.+:.+$/);
          expect(Number.isInteger(event.pointsDelta)).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });
});

// ── P5: validateFlag regex 분사 안전성 ─────────────────

/** 랜덤 프래그먼트 조합 정규식 패턴 생성기 (유효/무효 혼합 — 모두 통과해야 함) */
const patternArb = fc
  .array(
    fc.oneof(
      fc.constantFrom('a', 'b', 'ab', 'abc', 'x', 'y', '0'),
      fc.constantFrom('*', '+', '?', '{2,3}', '{1,}'),
      fc.constant('('),
      fc.constant(')'),
      fc.constant('|'),
      fc.constant('['),
      fc.constant(']'),
      fc.constant('[a-c]'),
      fc.constant('^'),
      fc.constant('$'),
      fc.constant('\\d'),
      fc.constant('\\w'),
      fc.constant('\\.'),
    ),
    { minLength: 1, maxLength: 25 },
  )
  .map((frags) => frags.join(''));

const payloadArb = fc.stringOf(fc.constantFrom('a', 'b', 'x', 'y', '0', '.', ' '), {
  maxLength: 12,
});

describe('P5: validateFlag regex 분사 — 절대 throw하지 않고 시간 제한 내 반환', () => {
  it('임의 패턴/페이로드에 대해 boolean을 반환하고 250ms 내 완료', () => {
    fc.assert(
      fc.property(patternArb, payloadArb, (pattern, payload) => {
        const start = performance.now();
        const result = validateFlag(
          { type: 'regex', pattern },
          payload,
          'team-x',
          'chal-y',
          'secret',
        );
        const elapsed = performance.now() - start;
        // throw하면 fast-check가 실패로 보고 — 여기 도달하면 "미예외" 입증
        expect(typeof result).toBe('boolean');
        // 관대한 상한: ReDoS가 새지 않은 한 실제 가드는 마이크로초 단위 반환
        expect(elapsed).toBeLessThan(250);
      }),
      { numRuns: 300 },
    );
  });

  it('긴 페이로드(40자)에서도 시간 제한 내 반환 — 지수 백트래킹 부재', () => {
    fc.assert(
      fc.property(patternArb, fc.constantFrom('a', 'b', 'x', 'y', '0'), (pattern, ch) => {
        const payload = ch.repeat(40);
        const start = performance.now();
        const result = validateFlag(
          { type: 'regex', pattern },
          payload,
          'team-x',
          'chal-y',
          'secret',
        );
        const elapsed = performance.now() - start;
        expect(typeof result).toBe('boolean');
        expect(elapsed).toBeLessThan(500);
      }),
      { numRuns: 150 },
    );
  });
});