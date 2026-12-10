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
import type { RuleTriggerContext, RuleUsageState } from '../../src/engines/types.js';
import { foldPhaseScores } from '../../src/api/phases.js';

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
  // M4 §3.5.2: emit_trigger 재진입 효과 (깊이/사이클 가드 포함)
  fc.record({
    type: fc.constant('emit_trigger' as const),
    trigger: fc.constantFrom(
      'manual' as const,
      'phase_started' as const,
      'time_elapsed' as const,
      'service_check_ok' as const,
      'flag_submitted' as const,
    ),
    subjectOverrides: fc.option(
      fc.record({ points: fc.integer({ min: 0, max: 1000 }) }),
      { nil: undefined },
    ),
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
  // M4 §3.5.1/§3.5.3: 우선순위와 한계 (선택 필드)
  priority: fc.option(fc.integer({ min: 0, max: 10 }), { nil: undefined }),
  limits: fc.option(
    fc.record({
      maxActivationsPerTrigger: fc.option(fc.integer({ min: 1, max: 50 }), { nil: undefined }),
      maxPointsPerHour: fc.option(fc.integer({ min: 0, max: 5000 }), { nil: undefined }),
    }),
    { nil: undefined },
  ),
});

/**
 * 프로퍼티 테스트 입력 계약: 규칙 id는 이벤트 내 유니크 (ScoringRule.id는 식별자).
 * ruleArb의 id 알파벳이 작아(5개 규칙 기준) 동일 id 충돌이 가능하고, 충돌 시
 * 같은 id의 복수 규칙이 멱등 키를 공유한다 (모호한 발동). 인덱스 접미사를
 * 결정적으로 부여해 유니크를 보장한다 — 엔진의 재진입 깊이 키(`...:{depth}:{effectIndex}`)와
 * 합쳐 발동 세대가 키에서 구분된다.
 */
const uniqueRulesArb = (maxLen: number): fc.Arbitrary<ScoringRule[]> =>
  fc
    .array(ruleArb, { maxLength: maxLen })
    .map((rules) => rules.map((r, i) => ({ ...r, id: `${r.id}-${i}` })));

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
      fc.property(uniqueRulesArb(5), contextArb, (rules, trigger) => {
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
      fc.property(uniqueRulesArb(5), contextArb, (rules, trigger) => {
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

  it('M4: 다중 효과 규칙의 멱등 키가 효과 인덱스로 고유 (§3.5.4)', () => {
    fc.assert(
      fc.property(uniqueRulesArb(5), contextArb, (rules, trigger) => {
        const { events } = evaluateRules(rules, trigger);
        // 같은 규칙 내 채점 이벤트 키는 서로 달라야 한다 (결함 수정 불변식)
        const byRule = new Map<string, string[]>();
        for (const event of events) {
          const ruleId = String(event.subject.ruleId);
          byRule.set(ruleId, [...(byRule.get(ruleId) ?? []), event.idempotencyKey]);
        }
        for (const keys of byRule.values()) {
          expect(new Set(keys).size).toBe(keys.length);
        }
      }),
      { numRuns: 200 },
    );
  });
});

// ── P3b: M4 한계 주입 결정성/순수성 ────────────────────

const usageArb: fc.Arbitrary<RuleUsageState> = fc.record({
  activations: fc.dictionary(
    fc.stringOf(fc.constantFrom('r', '1', ':', 'a', 'b'), { minLength: 1, maxLength: 12 }),
    fc.integer({ min: 0, max: 100 }),
  ),
  pointsLastHour: fc.dictionary(
    fc.stringOf(fc.constantFrom('r', '1', ':', 'a', 'b'), { minLength: 1, maxLength: 12 }),
    fc.integer({ min: 0, max: 10000 }),
  ),
});

describe('P3b: evaluateRules + RuleUsageState 결정성/순수성', () => {
  it('같은 입력 + 같은 usage → 동일 출력, usage 불변 (한계 검사 순수성)', () => {
    fc.assert(
      fc.property(
        uniqueRulesArb(4),
        contextArb,
        usageArb,
        (rules, trigger, usage) => {
          const snapshot = structuredClone(usage);
          const first = evaluateRules(rules, trigger, { usage });
          const second = evaluateRules(rules, trigger, { usage });
          expect(second).toEqual(first);
          // 순수성: 평가가 주입 상태를 변경하지 않는다
          expect(usage).toEqual(snapshot);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('재진입(emit_trigger) 포함 평가도 깊이 상한 내 종료 — throw 없음', () => {
    fc.assert(
      fc.property(uniqueRulesArb(5), contextArb, (rules, trigger) => {
        // throw하면 fast-check가 실패로 보고 — 여기 도달하면 "미예외" 입증
        const result = evaluateRules(rules, trigger);
        expect(Array.isArray(result.events)).toBe(true);
        expect(Array.isArray(result.suppressed)).toBe(true);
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

// ── M4 T9 확장: 결정성/불변식 속성 (규칙 DSL + 하이브리드 스냅샷) ───

/**
 * P6: 규칙 평가 입력 순서 무관성 (ADR-004 결정성 — M4 §3.5.1).
 * evaluateRules는 priority 내림차순 + rule id 오름차순으로 정렬하므로
 * 입력 배열 순서가 결과(이벤트/키/억제)에 영향 없다 — 같은 규칙 집합의
 * 임의 순서는 리플레이 동등성을 보장해야 한다.
 */
describe('P6: evaluateRules 입력 순서 무관성 (결정적 정렬)', () => {
  it('rules 배열을 뒤집어도/회전시켜도 동일한 평가 결과', () => {
    fc.assert(
      fc.property(uniqueRulesArb(5), contextArb, (rules, trigger) => {
        const base = evaluateRules(rules, trigger);
        const reversed = evaluateRules([...rules].reverse(), trigger);
        const rotated =
          rules.length > 1
            ? evaluateRules([...rules.slice(1), rules[0]!], trigger)
            : base;
        expect(reversed).toEqual(base);
        expect(rotated).toEqual(base);
      }),
      { numRuns: 150 },
    );
  });
});

/**
 * P7: 페이즈 스냅샷 폴드 순수성 (FR-H6 불변성 — M4 §3.4).
 * 페이즈 점수는 시간 창 내 원장 이벤트의 순수 함수다:
 * - 창 내 이벤트 순서는 폴드 결과에 영향 없다 (리플레이 동일성, ADR-004).
 * - 팀 없는 행은 총점에서 제외된다 (리더보드 시맨틱 일관성).
 * 실제 구현 foldPhaseScores(api/phases.ts)로 검증한다.
 */
describe('P7: 페이즈 폴드 순수성 — 순서/팀-null 불변 (FR-H6)', () => {
  const windowStart = new Date('2026-12-10T09:00:00Z');
  const windowEnd = new Date('2026-12-10T12:00:00Z');

  const rowArb = fc.record({
    teamId: fc.constantFrom('team-a', 'team-b', 'team-c'),
    type: fc.constantFrom(
      'FLAG_SOLVED' as const,
      'FIRST_BLOOD' as const,
      'PHASE_BONUS' as const,
      'RULE_EFFECT' as const,
      'DECAY_APPLY' as const,
    ),
    pointsDelta: fc.integer({ min: -500, max: 500 }),
    createdAt: fc.date({ min: windowStart, max: windowEnd }),
  });

  it('같은 창 내 이벤트 집합은 순서와 무관하게 같은 폴드 (리플레이 동일성)', () => {
    fc.assert(
      fc.property(fc.array(rowArb, { minLength: 1, maxLength: 8 }), (rows) => {
        const fold = foldPhaseScores(rows);
        const foldReversed = foldPhaseScores([...rows].reverse());
        expect(foldReversed).toEqual(fold);
      }),
      { numRuns: 150 },
    );
  });

  it('팀 없는 이벤트는 총점에서 제외된다 (리더보드 시맨틱 일관성)', () => {
    fc.assert(
      fc.property(fc.array(rowArb, { minLength: 1, maxLength: 6 }), (rows) => {
        const withNulls = [
          ...rows,
          {
            teamId: null as unknown as string,
            type: 'FLAG_SOLVED' as const,
            pointsDelta: 9999,
            createdAt: windowStart,
          },
        ];
        const fold = foldPhaseScores(withNulls);
        const plain = foldPhaseScores(rows);
        // 팀 null 행은 집계에서 제외 — 팀 집합과 각 팀 총점은 불변
        expect(fold.map((f) => f.teamId).sort()).toEqual(
          plain.map((f) => f.teamId).sort(),
        );
        for (const f of fold) {
          const original = plain.find((p) => p.teamId === f.teamId);
          expect(f.total).toBe(original?.total ?? 0);
        }
      }),
      { numRuns: 100 },
    );
  });
});