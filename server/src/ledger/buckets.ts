/**
 * 채점 이벤트 타입 → 리더보드 버킷 매핑 — 단일 진실 원천 (ADR-004).
 *
 * 채점 원장 폴드(ledger/store.ts)와 실시간 Redis 집계(realtime/leaderboard.ts)가
 * 같은 매핑을 사용한다. 두 곳에 미러링하면 총점 = Σ버킷 불변식이 갈라질 수
 * 있으므로 순수 함수 하나로 수렴시킨다 (DB/Redis 의존 없음 — 단위 테스트 가능).
 *
 * 버킷 표 (docs/03-data-model.md §1.11 ScoreBreakdown):
 * - jeopardy:  FLAG_SOLVED, FIRST_BLOOD, SECOND_BLOOD, HINT_COST, HINT_REFUND
 *              (HINT_COST는 음수 delta지만 jeopardy 채점의 일부로 버킷팅;
 *               HINT_REFUND는 FR-J10 hintRefundPolicy='full' 환불 — 양수 delta)
 * - attack:    AD_ATTACK_POINT
 * - defense:   AD_DEFENSE_POINT, AD_DOWNTIME_PENALTY
 * - koth:      KOTH_HOLD, KOTH_CAPTURE_BONUS
 * - bonus:     PHASE_BONUS, 그리고 양수(0 포함) RULE_EFFECT
 * - penalty:   DECAY_APPLY, ADMIN_ADJUSTMENT, 그리고 음수 RULE_EFFECT
 * - range:     RANGE_OBJECTIVE_POINT, RANGE_UPTIME_BONUS, RANGE_QUOTA_PENALTY
 *              (M5 레인지 — QUOTA_PENALTY는 음수 delta지만 range 버킷에 속한다)
 *
 * RULE_EFFECT는 부호가 버킷을 결정한다: delta >= 0 → bonus, delta < 0 → penalty.
 * 불변식: total = jeopardy + attack + defense + koth + bonus + penalty + range
 *        = sum(delta) (range는 레인지 채점 활성 이벤트에서만 0이 아님).
 */
import type { ScoreBreakdown, ScoringEventType } from '@flagstorm/shared';

/** ScoreBreakdown의 숫자 버킷 필드 키 */
export type Bucket = keyof ScoreBreakdown;

/** 모든 버킷이 0인 빈 분해 — 폴드 초기값/Redis 해시 필드 누수 기본값 */
export const EMPTY_BREAKDOWN: ScoreBreakdown = {
  jeopardy: 0,
  attack: 0,
  defense: 0,
  koth: 0,
  bonus: 0,
  penalty: 0,
  range: 0,
};

/**
 * 등록된 채점 이벤트 타입의 정적 버킷 매핑.
 * RULE_EFFECT는 정적으로 버킷팅할 수 없어(부호 의존) scoringTypeToBucket에서
 * 별도 처리된다 — 여기서는 임의 버킷으로 두고 런타임 분기가 덮어쓴다.
 */
export const BUCKET_BY_TYPE: Record<ScoringEventType, Bucket> = {
  FLAG_SOLVED: 'jeopardy',
  FIRST_BLOOD: 'jeopardy',
  SECOND_BLOOD: 'jeopardy',
  HINT_COST: 'jeopardy',
  HINT_REFUND: 'jeopardy',
  AD_ATTACK_POINT: 'attack',
  AD_DEFENSE_POINT: 'defense',
  AD_DOWNTIME_PENALTY: 'defense',
  KOTH_HOLD: 'koth',
  KOTH_CAPTURE_BONUS: 'koth',
  PHASE_BONUS: 'bonus',
  DECAY_APPLY: 'penalty',
  ADMIN_ADJUSTMENT: 'penalty',
  RULE_EFFECT: 'bonus', // RUNTIME: 부호에 따라 penalty로 재매핑됨
  RANGE_OBJECTIVE_POINT: 'range',
  RANGE_UPTIME_BONUS: 'range',
  RANGE_QUOTA_PENALTY: 'range',
};

/**
 * 채점 이벤트 타입 → 버킷.
 *
 * @param type — 원장 `type` 컬럼(text) 값. 미등록 타입이 유입될 수 있으므로
 *   중립 기본값 'bonus'로 폴백한다 (총점 = Σ버킷 불변식 유지 — 원장 폴드와
 *   실시간 집계가 동일하게 동작한다).
 * @param pointsDelta — RULE_EFFECT 버킷팅용 부호 (선택).
 */
export function scoringTypeToBucket(type: string, pointsDelta?: number): Bucket {
  switch (type) {
    case 'FLAG_SOLVED':
    case 'FIRST_BLOOD':
    case 'SECOND_BLOOD':
    case 'HINT_COST':
    case 'HINT_REFUND':
      return 'jeopardy';
    case 'AD_ATTACK_POINT':
      return 'attack';
    case 'AD_DEFENSE_POINT':
    case 'AD_DOWNTIME_PENALTY':
      return 'defense';
    case 'KOTH_HOLD':
    case 'KOTH_CAPTURE_BONUS':
      return 'koth';
    case 'PHASE_BONUS':
      return 'bonus';
    case 'RULE_EFFECT':
      return (pointsDelta ?? 0) >= 0 ? 'bonus' : 'penalty';
    case 'DECAY_APPLY':
    case 'ADMIN_ADJUSTMENT':
      return 'penalty';
    case 'RANGE_OBJECTIVE_POINT':
    case 'RANGE_UPTIME_BONUS':
    case 'RANGE_QUOTA_PENALTY':
      return 'range';
    default:
      return 'bonus';
  }
}