/**
 * 실시간 계층 순수 헬퍼 — DB/Redis 없이 단위 테스트 가능.
 *
 * 버킷 매핑의 진실 원천은 ledger/buckets.ts (채점 원장 폴드 매핑, ADR-004)다.
 * 이 모듈은 실시간 계층consumer 편의를 위해 재노출한다 — 매핑이 두 곳에
 * 미러링되어 총점 = Σ버킷 불변식이 갈라지는 것을 막는다.
 */
import type { ScoreBreakdown } from '@flagstorm/shared';
import {
  EMPTY_BREAKDOWN as CANONICAL_EMPTY_BREAKDOWN,
  scoringTypeToBucket,
  type Bucket as CanonicalBucket,
} from '../ledger/buckets.js';

/** 점수 분해 버킷 (ScoreBreakdown 키) — 정원은 ledger/buckets */
export type Bucket = CanonicalBucket;

/** 모든 버킷이 0인 빈 분해 — Redis 해시 필드 누수 시 기본값 (정원 재노출) */
export const EMPTY_BREAKDOWN: ScoreBreakdown = CANONICAL_EMPTY_BREAKDOWN;

/**
 * 채점 이벤트 타입 → 분해 버킷 매핑 (정원 ledger/buckets.ts 재노출).
 * 요약: jeopardy(FLAG_SOLVED/FIRST_BLOOD/SECOND_BLOOD/HINT_COST),
 * attack(AD_ATTACK_POINT), defense(AD_DEFENSE_POINT/AD_DOWNTIME_PENALTY),
 * koth(KOTH_HOLD/KOTH_CAPTURE_BONUS), bonus(PHASE_BONUS + 양수 RULE_EFFECT),
 * penalty(DECAY_APPLY/ADMIN_ADJUSTMENT + 음수 RULE_EFFECT),
 * range(RANGE_*), 미등록 타입 → bonus (중립 기본값; total = Σ버킷 불변식 유지).
 */
export { scoringTypeToBucket };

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