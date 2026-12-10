/**
 * 실시간 계층 순수 헬퍼 — DB/Redis 없이 단위 테스트 가능.
 * 버킷 매핑은 채점 원장 폴드 매핑(ADR-004)과 미러링한다.
 */
import type { ScoreBreakdown } from '@flagstorm/shared';

/** 점수 분해 버킷 (ScoreBreakdown 키) */
export type Bucket = keyof ScoreBreakdown;

/** 모든 버킷이 0인 빈 분해 — Redis 해시 필드 누수 시 기본값 */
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
 * 채점 이벤트 타입 → 분해 버킷 매핑.
 *
 * - FLAG_SOLVED / FIRST_BLOOD / SECOND_BLOOD / HINT_COST → jeopardy
 * - AD_ATTACK_POINT → attack
 * - AD_DEFENSE_POINT / AD_DOWNTIME_PENALTY → defense
 * - KOTH_HOLD / KOTH_CAPTURE_BONUS → koth
 * - PHASE_BONUS → bonus
 * - RULE_EFFECT → pointsDelta >= 0 이면 bonus, 음수면 penalty
 * - DECAY_APPLY / ADMIN_ADJUSTMENT → penalty
 * - RANGE_OBJECTIVE_POINT / RANGE_UPTIME_BONUS / RANGE_QUOTA_PENALTY → range
 * - 미등록 타입 → bonus (중립 기본값; total = Σ버킷 불변식 유지)
 */
export function scoringTypeToBucket(type: string, pointsDelta?: number): Bucket {
  switch (type) {
    case 'FLAG_SOLVED':
    case 'FIRST_BLOOD':
    case 'SECOND_BLOOD':
    case 'HINT_COST':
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

/** 랭크 계산 입력 — teamId와 총점만 있으면 충분 */
export interface Rankable {
  teamId: string;
  total: number;
}

/**
 * 동점 처리가 결정적인 랭크 계산.
 * 정렬 규칙: total 내림차순, 동점이면 teamId 오름차순.
 * 입력 순서와 무관하게 동일한 랭크를 반환하며, 반환 배열은 입력 순서에 정렬된다.
 */
export function computeRank(entries: Rankable[]): number[] {
  const order = entries
    .map((_, i) => i)
    .sort((a, b) => {
      const diff = entries[b].total - entries[a].total;
      if (diff !== 0) return diff;
      const ta = entries[a].teamId;
      const tb = entries[b].teamId;
      return ta < tb ? -1 : ta > tb ? 1 : 0;
    });
  const ranks = new Array<number>(entries.length);
  for (const [pos, idx] of order.entries()) {
    ranks[idx] = pos + 1;
  }
  return ranks;
}