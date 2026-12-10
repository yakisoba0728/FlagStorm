/**
 * 단위 테스트 — 순수 헬퍼 (인프라 불필요).
 */
import { describe, expect, it } from 'vitest';
import type { ScoringEventType } from '@flagstorm/shared';
import { computeRank, scoringTypeToBucket } from '../../src/realtime/helpers.js';

/** shared 계약의 모든 채점 이벤트 타입 (완료 조건: 매핑 누락 없음) */
const ALL_SCORING_TYPES: ScoringEventType[] = [
  'FLAG_SOLVED',
  'FIRST_BLOOD',
  'SECOND_BLOOD',
  'HINT_COST',
  'DECAY_APPLY',
  'AD_ATTACK_POINT',
  'AD_DEFENSE_POINT',
  'AD_DOWNTIME_PENALTY',
  'KOTH_HOLD',
  'KOTH_CAPTURE_BONUS',
  'RULE_EFFECT',
  'PHASE_BONUS',
  'ADMIN_ADJUSTMENT',
];

describe('scoringTypeToBucket', () => {
  it('모든 ScoringEventType에 대해 유효한 버킷을 반환한다', () => {
    const valid = new Set(['jeopardy', 'attack', 'defense', 'koth', 'bonus', 'penalty']);
    for (const type of ALL_SCORING_TYPES) {
      expect(valid.has(scoringTypeToBucket(type)), type).toBe(true);
    }
  });

  it('jeopardy 계열 타입 → jeopardy', () => {
    for (const type of ['FLAG_SOLVED', 'FIRST_BLOOD', 'SECOND_BLOOD', 'HINT_COST']) {
      expect(scoringTypeToBucket(type)).toBe('jeopardy');
    }
  });

  it('A&D 타입 → attack/defense', () => {
    expect(scoringTypeToBucket('AD_ATTACK_POINT')).toBe('attack');
    expect(scoringTypeToBucket('AD_DEFENSE_POINT')).toBe('defense');
    expect(scoringTypeToBucket('AD_DOWNTIME_PENALTY')).toBe('defense');
  });

  it('KoTH 타입 → koth', () => {
    expect(scoringTypeToBucket('KOTH_HOLD')).toBe('koth');
    expect(scoringTypeToBucket('KOTH_CAPTURE_BONUS')).toBe('koth');
  });

  it('PHASE_BONUS → bonus', () => {
    expect(scoringTypeToBucket('PHASE_BONUS')).toBe('bonus');
  });

  it('RULE_EFFECT는 pointsDelta 부호로 bonus/penalty 결정', () => {
    expect(scoringTypeToBucket('RULE_EFFECT', 50)).toBe('bonus');
    expect(scoringTypeToBucket('RULE_EFFECT', 0)).toBe('bonus');
    expect(scoringTypeToBucket('RULE_EFFECT', -25)).toBe('penalty');
  });

  it('DECAY_APPLY / ADMIN_ADJUSTMENT → penalty', () => {
    expect(scoringTypeToBucket('DECAY_APPLY')).toBe('penalty');
    expect(scoringTypeToBucket('ADMIN_ADJUSTMENT')).toBe('penalty');
  });

  it('미등록 타입은 중립 기본값 bonus', () => {
    expect(scoringTypeToBucket('SOMETHING_NEW')).toBe('bonus');
  });
});

describe('computeRank', () => {
  it('total 내림차순 랭크 (1-based)', () => {
    // 정렬 결과: b(300)→1, c(200)→2, a(100)→3
    const ranks = computeRank([
      { teamId: 'a', total: 100 },
      { teamId: 'b', total: 300 },
      { teamId: 'c', total: 200 },
    ]);
    expect(ranks).toEqual([3, 1, 2]);
  });

  it('동점이면 teamId 오름차순으로 결정적 동점 처리', () => {
    const ranks = computeRank([
      { teamId: 'zeta', total: 100 },
      { teamId: 'alpha', total: 100 },
    ]);
    expect(ranks).toEqual([2, 1]); // alpha < zeta (문자열 오름차순)
  });

  it('입력 순서가 달라도 동일한 랭크 (결정성)', () => {
    const a = [
      { teamId: 't1', total: 50 },
      { teamId: 't2', total: 50 },
      { teamId: 't3', total: 90 },
    ];
    const b = [
      { teamId: 't3', total: 90 },
      { teamId: 't2', total: 50 },
      { teamId: 't1', total: 50 },
    ];
    // a: 정렬 t3(90)→1, t1(50)→2, t2(50)→3 → 입력순 [2, 3, 1]
    // b: 정렬 t3(90)→1, t1(50)→2, t2(50)→3 → 입력순 [1, 3, 2]
    expect(computeRank(a)).toEqual([2, 3, 1]);
    expect(computeRank(b)).toEqual([1, 3, 2]);
  });

  it('부분 동점 + 단조 랭크: 랭크는 1..n 순열', () => {
    const entries = Array.from({ length: 5 }, (_, i) => ({
      teamId: `team-${i}`,
      total: i % 2 === 0 ? 10 : 20,
    }));
    const ranks = computeRank(entries);
    expect([...ranks].sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5]);
    // total 20 team들(team-1, team-3)이 total 10 team들보다 앞 Rank
    expect(ranks[1]).toBeLessThan(ranks[0]);
    expect(ranks[3]).toBeLessThan(ranks[2]);
  });

  it('빈 배열 → 빈 랭크', () => {
    expect(computeRank([])).toEqual([]);
  });
});