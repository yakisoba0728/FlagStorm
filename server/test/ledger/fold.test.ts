/**
 * foldScoringEvents 순수 단위 테스트 (DB 불필요).
 * 버킷 매핑과 총점 불변식(전체 버킷 합 = delta 합)을 검증한다.
 */
import { describe, expect, it } from 'vitest';
import type { ScoringEventType } from '@flagstorm/shared';
import { foldScoringEvents } from '../../src/ledger/store.js';
import type { FoldableEvent } from '../../src/ledger/types.js';

function ev(type: ScoringEventType, pointsDelta: number): FoldableEvent {
  return { type, pointsDelta };
}

function total(b: ReturnType<typeof foldScoringEvents>): number {
  return (
    b.jeopardy +
    b.attack +
    b.defense +
    b.koth +
    b.bonus +
    b.penalty +
    (b.range ?? 0)
  );
}

describe('foldScoringEvents', () => {
  it('empty list → all-zero breakdown', () => {
    expect(foldScoringEvents([])).toEqual({
      jeopardy: 0,
      attack: 0,
      defense: 0,
      koth: 0,
      bonus: 0,
      penalty: 0,
      range: 0, // M5 레인지 버킷 (RANGE_* 이벤트 폴드)
    });
  });

  it('jeopardy bucket: FLAG_SOLVED, FIRST_BLOOD, SECOND_BLOOD, HINT_COST', () => {
    const b = foldScoringEvents([
      ev('FLAG_SOLVED', 100),
      ev('FIRST_BLOOD', 50),
      ev('SECOND_BLOOD', 25),
      ev('HINT_COST', -20),
    ]);
    expect(b.jeopardy).toBe(155); // 100+50+25-20
    expect(b.attack).toBe(0);
    expect(b.defense).toBe(0);
    expect(b.koth).toBe(0);
    expect(b.bonus).toBe(0);
    expect(b.penalty).toBe(0);
    expect(total(b)).toBe(155);
  });

  it('attack bucket: AD_ATTACK_POINT', () => {
    const b = foldScoringEvents([ev('AD_ATTACK_POINT', 30), ev('AD_ATTACK_POINT', 20)]);
    expect(b.attack).toBe(50);
    expect(total(b)).toBe(50);
  });

  it('defense bucket: AD_DEFENSE_POINT, AD_DOWNTIME_PENALTY', () => {
    const b = foldScoringEvents([
      ev('AD_DEFENSE_POINT', 60),
      ev('AD_DOWNTIME_PENALTY', -10),
    ]);
    expect(b.defense).toBe(50);
    expect(total(b)).toBe(50);
  });

  it('koth bucket: KOTH_HOLD, KOTH_CAPTURE_BONUS', () => {
    const b = foldScoringEvents([
      ev('KOTH_HOLD', 40),
      ev('KOTH_CAPTURE_BONUS', 15),
    ]);
    expect(b.koth).toBe(55);
    expect(total(b)).toBe(55);
  });

  it('bonus bucket: PHASE_BONUS and positive RULE_EFFECT', () => {
    const b = foldScoringEvents([
      ev('PHASE_BONUS', 200),
      ev('RULE_EFFECT', 35),
      ev('RULE_EFFECT', 0), // 0은 bonus 버킷 (>= 0)
    ]);
    expect(b.bonus).toBe(235);
    expect(b.penalty).toBe(0);
    expect(total(b)).toBe(235);
  });

  it('penalty bucket: DECAY_APPLY, ADMIN_ADJUSTMENT, negative RULE_EFFECT', () => {
    const b = foldScoringEvents([
      ev('DECAY_APPLY', -15),
      ev('ADMIN_ADJUSTMENT', -40),
      ev('RULE_EFFECT', -25),
    ]);
    expect(b.penalty).toBe(-80);
    expect(b.bonus).toBe(0);
    expect(total(b)).toBe(-80);
  });

  it('RULE_EFFECT sign splits buckets: positive → bonus, negative → penalty', () => {
    const b = foldScoringEvents([
      ev('RULE_EFFECT', 100),
      ev('RULE_EFFECT', -30),
    ]);
    expect(b.bonus).toBe(100);
    expect(b.penalty).toBe(-30);
    expect(total(b)).toBe(70);
  });

  it('total invariant holds for a mixed ledger', () => {
    const events: FoldableEvent[] = [
      ev('FLAG_SOLVED', 100),
      ev('FIRST_BLOOD', 50),
      ev('HINT_COST', -20),
      ev('AD_ATTACK_POINT', 30),
      ev('AD_DEFENSE_POINT', 60),
      ev('AD_DOWNTIME_PENALTY', -10),
      ev('KOTH_HOLD', 40),
      ev('KOTH_CAPTURE_BONUS', 15),
      ev('PHASE_BONUS', 200),
      ev('RULE_EFFECT', 25),
      ev('RULE_EFFECT', -5),
      ev('DECAY_APPLY', -12),
      ev('ADMIN_ADJUSTMENT', -7),
    ];
    const b = foldScoringEvents(events);
    const sumDelta = events.reduce((acc, e) => acc + e.pointsDelta, 0);
    expect(total(b)).toBe(sumDelta);
    // 명시적 기대값
    expect(b.jeopardy).toBe(130); // 100+50-20
    expect(b.attack).toBe(30);
    expect(b.defense).toBe(50); // 60-10
    expect(b.koth).toBe(55); // 40+15
    expect(b.bonus).toBe(225); // 200+25
    expect(b.penalty).toBe(-24); // -5-12-7
    expect(sumDelta).toBe(466);
  });

  it('fold is order-independent within buckets (sum semantics)', () => {
    const a = foldScoringEvents([ev('FLAG_SOLVED', 100), ev('HINT_COST', -20)]);
    const b = foldScoringEvents([ev('HINT_COST', -20), ev('FLAG_SOLVED', 100)]);
    expect(a).toEqual(b);
  });

  it('미등록 타입은 중립 기본값 bonus로 폴드된다 (스키마 밖 타입 방어)', () => {
    // 원장 type 컬럼은 text — 스키마 밖 값이 유입될 수 있다. 실시간 집계
    // (scoringTypeToBucket)와 동일한 중립 기본값으로 총점 = Σ버킷 불변식을 유지한다.
    const b = foldScoringEvents([
      { type: 'SOMETHING_NEW' as ScoringEventType, pointsDelta: 42 },
      ev('FLAG_SOLVED', 100),
    ]);
    expect(b.bonus).toBe(42);
    expect(b.jeopardy).toBe(100);
    expect(total(b)).toBe(142);
  });

  it('range bucket: RANGE_OBJECTIVE_POINT, RANGE_UPTIME_BONUS, RANGE_QUOTA_PENALTY', () => {
    const b = foldScoringEvents([
      ev('RANGE_OBJECTIVE_POINT', 80),
      ev('RANGE_UPTIME_BONUS', 20),
      ev('RANGE_QUOTA_PENALTY', -10), // 음수 delta지만 range 버킷 (M5)
    ]);
    expect(b.range).toBe(90);
    expect(total(b)).toBe(90);
  });
});