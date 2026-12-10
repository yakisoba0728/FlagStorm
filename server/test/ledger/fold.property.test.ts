/**
 * P1 (속성 테스트): 폴드 합계 불변식.
 *
 * 임의로 생성된 이벤트 목록에 대해:
 * 1. total(breakdown) === sum(pointsDelta) — 버킷 분할이 점수를 잃지 않는다.
 * 2. 각 버킷 값 === 테스트 쪽 독립 매핑 테이블로 재계한 기대값.
 * 3. 단조성 (docs/03-data-model.md §3.3 + 스트림 B 브리프): 음수 delta는
 *    DECAY_APPLY / ADMIN_ADJUSTMENT / 음수 RULE_EFFECT / HINT_COST에서만
 *    발생 — 생성기도 이 제약을 따른다.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { ScoringEventType } from '@flagstorm/shared';
import { foldScoringEvents } from '../../src/ledger/store.js';
import type { FoldableEvent } from '../../src/ledger/types.js';

/** 테스트 측 독립 기대 매핑 (구현의 BUCKET_BY_TYPE과 별개로 재서술) */
const EXPECTED_BUCKET: Record<
  ScoringEventType,
  'jeopardy' | 'attack' | 'defense' | 'koth' | 'bonus' | 'penalty' | 'range'
> = {
  FLAG_SOLVED: 'jeopardy',
  FIRST_BLOOD: 'jeopardy',
  SECOND_BLOOD: 'jeopardy',
  HINT_COST: 'jeopardy',
  AD_ATTACK_POINT: 'attack',
  AD_DEFENSE_POINT: 'defense',
  AD_DOWNTIME_PENALTY: 'defense',
  KOTH_HOLD: 'koth',
  KOTH_CAPTURE_BONUS: 'koth',
  PHASE_BONUS: 'bonus',
  DECAY_APPLY: 'penalty',
  ADMIN_ADJUSTMENT: 'penalty',
  RULE_EFFECT: 'bonus', // RULE_EFFECT는 부호로 결정 — 아래에서 별도 처리
  // M5 레인지 채점 (FR-C1..C4) — range 버킷
  RANGE_OBJECTIVE_POINT: 'range',
  RANGE_UPTIME_BONUS: 'range',
  RANGE_QUOTA_PENALTY: 'range',
};

function expectedBucket(type: ScoringEventType, delta: number): keyof ReturnType<typeof foldScoringEvents> {
  if (type === 'RULE_EFFECT') return delta < 0 ? 'penalty' : 'bonus';
  return EXPECTED_BUCKET[type];
}

/**
 * 단조성 제약을 따른 이벤트 생성기 — 엔진 실제 산출 부호와 정합:
 * - 음수 허용: HINT_COST(≤0), DECAY_APPLY(<0), ADMIN_ADJUSTMENT(±), RULE_EFFECT(±),
 *   RANGE_QUOTA_PENALTY(<0 — computeQuotaPenaltyEvents는 음수 delta),
 *   AD_DOWNTIME_PENALTY(≤0 — computeDefenseTickEvents는 −floor(분당 penalty×주기간/60))
 * - 음수 불가(≥0): FLAG_SOLVED, FIRST_BLOOD, SECOND_BLOOD, AD_ATTACK_POINT,
 *   AD_DEFENSE_POINT, KOTH_HOLD, KOTH_CAPTURE_BONUS, PHASE_BONUS,
 *   RANGE_OBJECTIVE_POINT, RANGE_UPTIME_BONUS
 */
const eventArb: fc.Arbitrary<FoldableEvent> = fc.oneof(
  fc.record({ type: fc.constant('FLAG_SOLVED' as const), pointsDelta: fc.nat({ max: 1000 }) }),
  fc.record({ type: fc.constant('FIRST_BLOOD' as const), pointsDelta: fc.nat({ max: 500 }) }),
  fc.record({ type: fc.constant('SECOND_BLOOD' as const), pointsDelta: fc.nat({ max: 500 }) }),
  fc.record({ type: fc.constant('HINT_COST' as const), pointsDelta: fc.nat({ max: 500 }).map((n) => -n) }),
  fc.record({ type: fc.constant('DECAY_APPLY' as const), pointsDelta: fc.integer({ min: 1, max: 200 }).map((n) => -n) }),
  fc.record({ type: fc.constant('AD_ATTACK_POINT' as const), pointsDelta: fc.nat({ max: 300 }) }),
  fc.record({ type: fc.constant('AD_DEFENSE_POINT' as const), pointsDelta: fc.nat({ max: 300 }) }),
  fc.record({ type: fc.constant('AD_DOWNTIME_PENALTY' as const), pointsDelta: fc.integer({ min: -100, max: 0 }) }),
  fc.record({ type: fc.constant('KOTH_HOLD' as const), pointsDelta: fc.nat({ max: 500 }) }),
  fc.record({ type: fc.constant('KOTH_CAPTURE_BONUS' as const), pointsDelta: fc.nat({ max: 500 }) }),
  fc.record({ type: fc.constant('RULE_EFFECT' as const), pointsDelta: fc.integer({ min: -500, max: 500 }) }),
  fc.record({ type: fc.constant('PHASE_BONUS' as const), pointsDelta: fc.nat({ max: 1000 }) }),
  fc.record({ type: fc.constant('ADMIN_ADJUSTMENT' as const), pointsDelta: fc.integer({ min: -500, max: 500 }) }),
  // M5 레인지 채점 (FR-C1..C4) — range 버킷
  fc.record({ type: fc.constant('RANGE_OBJECTIVE_POINT' as const), pointsDelta: fc.nat({ max: 300 }) }),
  fc.record({ type: fc.constant('RANGE_UPTIME_BONUS' as const), pointsDelta: fc.nat({ max: 100 }) }),
  fc.record({ type: fc.constant('RANGE_QUOTA_PENALTY' as const), pointsDelta: fc.nat({ max: 100 }).map((n) => -n) }),
);

/**
 * 음수 delta 허용 타입 — 생성기 계약이자 엔진 부호 규약의 문서화.
 * 불변식 3은 이 규약이 생성기 산출물에 성립함을 검증한다 (foldScoringEvents
 * 자체는 부호를 강제하지 않으므로, 규약 검증의 의미 있는 자리는 Here다).
 */
const NEGATIVE_DELTA_TYPES = new Set<ScoringEventType>([
  'HINT_COST',
  'DECAY_APPLY',
  'ADMIN_ADJUSTMENT',
  'RULE_EFFECT',
  'RANGE_QUOTA_PENALTY', // 쿼터 초과 페널티 — 음수 delta (range 버킷)
  'AD_DOWNTIME_PENALTY', // 다운타임 페널티 — 음수 delta (defense 버킷)
]);

describe('P1: foldScoringEvents 속성', () => {
  it('total === sum of deltas, and buckets match independent mapping', () => {
    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 60 }), (events) => {
        const breakdown = foldScoringEvents(events);
        const total =
          breakdown.jeopardy +
          breakdown.attack +
          breakdown.defense +
          breakdown.koth +
          breakdown.bonus +
          breakdown.penalty +
          (breakdown.range ?? 0);
        const sumDelta = events.reduce((acc, e) => acc + e.pointsDelta, 0);

        // 불변식 1: 총점 보존
        expect(total).toBe(sumDelta);

        // 불변식 2: 독립 매핑으로 재계한 버킷별 기대값과 일치
        const expected = {
          jeopardy: 0,
          attack: 0,
          defense: 0,
          koth: 0,
          bonus: 0,
          penalty: 0,
          range: 0,
        };
        for (const e of events) {
          expected[expectedBucket(e.type, e.pointsDelta)] += e.pointsDelta;
        }
        expect(breakdown).toEqual(expected);

        // 불변식 3: 단조성 — 음수 delta는 허용 타입에서만 발생
        for (const e of events) {
          if (e.pointsDelta < 0) {
            expect(NEGATIVE_DELTA_TYPES.has(e.type)).toBe(true);
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it('fold of shuffled-within-nothing list keeps totals (order independence of sum)', () => {
    // 폴드는 버킷 덧셈이라 순서 무관 — 같은 멀티셋이면 같은 결과
    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 40 }), (events) => {
        const reversed = [...events].reverse();
        expect(foldScoringEvents(reversed)).toEqual(foldScoringEvents(events));
      }),
      { numRuns: 100 },
    );
  });
});