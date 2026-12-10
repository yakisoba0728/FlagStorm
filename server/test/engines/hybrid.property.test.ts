/**
 * 하이브리드 집계 속성 테스트 (fast-check — M4 §7.2).
 * - 집계 불변식: weighted = Σ(s_i×w_i)/100 (floor), replacement = 마지막 페이즈,
 *   carry_forward 누적 ≥ 각 페이즈 기여분 + 단조
 * - 단조성 (ADR-004 정신): 페이즈 점수가 올라가면 집계 총점은 감소하지 않는다
 * - 정규화 불변식: 0 ≤ total ≤ phaseMax → percent_of_max ∈ [0, 100]
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type {
  AggregateStrategy,
  PhaseAggregateInput,
} from '../../src/engines/hybrid.js';
import {
  aggregateLeaderboard,
  aggregateTeamPhases,
  applyQualifierCutoff,
  normalizePhaseTotal,
} from '../../src/engines/hybrid.js';

const strategyArb: fc.Arbitrary<AggregateStrategy> = fc.constantFrom(
  'sum',
  'weighted',
  'carry_forward',
  'replacement',
);

/** 비음 페이즈 점수 + 선택 가중치/정규화 (집계 불변식 검증용) */
const phaseArb: fc.Arbitrary<PhaseAggregateInput> = fc.record({
  phaseKey: fc.stringOf(fc.constantFrom('p', '1', '2', '3'), { minLength: 1, maxLength: 4 }),
  total: fc.integer({ min: 0, max: 100000 }),
  weight: fc.option(fc.integer({ min: 1, max: 100 }), { nil: undefined }),
  normalize: fc.option(
    fc.constantFrom('none' as const, 'percent_of_max' as const),
    { nil: undefined },
  ),
  phaseMax: fc.option(fc.integer({ min: 1, max: 100000 }), { nil: undefined }),
});

const phasesArb = fc.array(phaseArb, { minLength: 1, maxLength: 5 });

describe('P-H1: 정규화 불변식', () => {
  it('percent_of_max는 floor(total×100/max)이고 0≤total≤max면 [0,100] 범위', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1000000 }),
        fc.integer({ min: 1, max: 1000000 }),
        (total, max) => {
          const normalized = normalizePhaseTotal(total, 'percent_of_max', max);
          expect(normalized).toBe(Math.floor((total * 100) / max));
          if (total <= max) {
            expect(normalized).toBeGreaterThanOrEqual(0);
            expect(normalized).toBeLessThanOrEqual(100);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("normalize 'none'은 항등", () => {
    fc.assert(
      fc.property(fc.integer({ min: -100000, max: 1000000 }), (total) => {
        expect(normalizePhaseTotal(total, 'none')).toBe(total);
      }),
      { numRuns: 100 },
    );
  });
});

describe('P-H2: 전략별 집계 불변식', () => {
  it('sum(기본 가중치) = Σ 페이즈 점수', () => {
    fc.assert(
      fc.property(phasesArb, (phases) => {
        const normalizedPhases = phases.map((p) => ({ ...p, normalize: 'none' as const, weight: undefined }));
        const result = aggregateTeamPhases('t', normalizedPhases, 'sum');
        const expected = normalizedPhases.reduce((sum, p) => sum + p.total, 0);
        expect(result.total).toBe(expected);
      }),
      { numRuns: 200 },
    );
  });

  it('weighted는 floor(Σ s_i×w_i / 100) — 가중치 100 uniform이면 Σ와 동일', () => {
    fc.assert(
      fc.property(phasesArb, (phases) => {
        const uniform = phases.map((p) => ({
          ...p,
          normalize: 'none' as const,
          weight: 100,
        }));
        const result = aggregateTeamPhases('t', uniform, 'weighted');
        const expected = uniform.reduce((sum, p) => sum + p.total * 100, 0);
        // floor(Σ(s×100)/100) = Σ s (정수)
        expect(result.total).toBe(Math.floor(expected / 100));
        expect(result.total).toBe(uniform.reduce((sum, p) => sum + p.total, 0));
      }),
      { numRuns: 200 },
    );
  });

  it('동일 입력에서 weighted ≤ sum (비음 점수, 가중치 ≥ 1)', () => {
    // sum = Σ t×w, weighted = floor(Σ t×w / 100) — w ≥ 1이면 가중 후 /=100은 감소
    fc.assert(
      fc.property(phasesArb, (phases) => {
        const sumTotal = aggregateTeamPhases('t', phases, 'sum').total;
        const weightedTotal = aggregateTeamPhases('t', phases, 'weighted').total;
        expect(weightedTotal).toBeLessThanOrEqual(sumTotal);
        expect(weightedTotal).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 200 },
    );
  });

  it('replacement = 마지막 페이즈 단독 집계 (구조적 동등)', () => {
    fc.assert(
      fc.property(phasesArb, (phases) => {
        const multi = aggregateTeamPhases('t', phases, 'replacement');
        const last = phases[phases.length - 1];
        const single = aggregateTeamPhases('t', [last], 'replacement');
        expect(multi.total).toBe(single.total);
        expect(multi.total).toBe(
          normalizePhaseTotal(last.total, last.normalize ?? 'none', last.phaseMax),
        );
      }),
      { numRuns: 200 },
    );
  });

  it('carry_forward: 마지막 누적값 = 최종 총점, 누적은 비감소, 누적 ≥ 각 기여분', () => {
    fc.assert(
      fc.property(phasesArb, (phases) => {
        const result = aggregateTeamPhases('t', phases, 'carry_forward');
        const cumulatives = result.phases.map((p) => p.cumulative ?? 0);
        // 마지막 누적값 = 최종 총점 (경계 누적 시맨틱)
        expect(cumulatives[cumulatives.length - 1]).toBe(result.total);
        // 비음 점수 + 비음 가중치 → 누적 단조 비감소
        for (let i = 1; i < cumulatives.length; i++) {
          expect(cumulatives[i]!).toBeGreaterThanOrEqual(cumulatives[i - 1]!);
        }
        // 누적 ≥ 각 페이즈 기여분 (경계까지의 합이 구성요소 이상)
        result.phases.forEach((p, i) => {
          expect(cumulatives[i]!).toBeGreaterThanOrEqual(p.contribution);
        });
      }),
      { numRuns: 200 },
    );
  });

  it('빈 페이즈는 모든 전략에서 총점 0', () => {
    fc.assert(
      fc.property(strategyArb, (strategy) => {
        const result = aggregateTeamPhases('t', [], strategy);
        expect(result.total).toBe(0);
        expect(result.phases).toEqual([]);
      }),
      { numRuns: 20 },
    );
  });
});

describe('P-H3: 단조성 — 페이즈 점수 증가 → 집계 총점 비감소 (ADR-004)', () => {
  it('모든 페이즈 점수에 비음 증가량을 더하면 총점은 감소하지 않는다', () => {
    fc.assert(
      fc.property(
        phasesArb,
        fc.array(fc.integer({ min: 0, max: 10000 }), { minLength: 1, maxLength: 5 }),
        strategyArb,
        (phases, boosts, strategy) => {
          const base = aggregateTeamPhases('t', phases, strategy).total;
          const boosted = aggregateTeamPhases(
            't',
            phases.map((p, i) => ({ ...p, total: p.total + (boosts[i] ?? 0) })),
            strategy,
          ).total;
          expect(boosted).toBeGreaterThanOrEqual(base);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('리더보드 순위도 단조 — 한 팀의 총점 증가가 랭크 열화를 만들지 않는다', () => {
    fc.assert(
      fc.property(phasesArb, strategyArb, (phases, strategy) => {
        const before = aggregateLeaderboard(
          [
            { teamId: 'a', phases },
            { teamId: 'b', phases: [{ phaseKey: 'p', total: 0 }] },
          ],
          strategy,
        );
        const after = aggregateLeaderboard(
          [
            { teamId: 'a', phases: phases.map((p) => ({ ...p, total: p.total + 500 })) },
            { teamId: 'b', phases: [{ phaseKey: 'p', total: 0 }] },
          ],
          strategy,
        );
        const rankOf = (id: string, list: typeof before) =>
          list.find((e) => e.teamId === id)?.rank ?? Number.MAX_SAFE_INTEGER;
        // a의 총점이 올라가면 순위는 나빠지지 않는다 (1이 1위)
        expect(rankOf('a', after)).toBeLessThanOrEqual(rankOf('a', before));
      }),
      { numRuns: 100 },
    );
  });
});

describe('P-H4: 진출 판정 불변식', () => {
  it('진출 팀은 최소 한 조건을 만족하고, 미진출 팀은 최소 한 조건을 위반한다', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            teamId: fc.uuid(),
            rank: fc.integer({ min: 1, max: 50 }),
            total: fc.integer({ min: 0, max: 100000 }),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        fc.record({
          advanceTopN: fc.option(fc.integer({ min: 1, max: 50 }), { nil: undefined }),
          advancePercent: fc.option(fc.integer({ min: 1, max: 100 }), { nil: undefined }),
          minPoints: fc.option(fc.integer({ min: 0, max: 100000 }), { nil: undefined }),
        }),
        (entries, qualifier) => {
          const result = applyQualifierCutoff(entries, qualifier);
          const n = entries.length;
          const percentCutoff =
            qualifier.advancePercent !== undefined
              ? Math.max(1, Math.floor((n * qualifier.advancePercent) / 100))
              : undefined;
          for (const entry of result) {
            const byTopN =
              qualifier.advanceTopN === undefined || entry.rank <= qualifier.advanceTopN;
            const byPercent =
              percentCutoff === undefined || entry.rank <= percentCutoff;
            const byMinPoints =
              qualifier.minPoints === undefined || entry.total >= qualifier.minPoints;
            const expectedAdvanced = byTopN && byPercent && byMinPoints;
            expect(entry.advanced).toBe(expectedAdvanced);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('qualifier 없음 → 전원 진출', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ teamId: fc.uuid(), rank: fc.integer({ min: 1, max: 10 }), total: fc.integer({ min: 0, max: 1000 }) }), { minLength: 0, maxLength: 10 }),
        (entries) => {
          expect(applyQualifierCutoff(entries, undefined).every((e) => e.advanced)).toBe(true);
        },
      ),
      { numRuns: 50 },
    );
  });
});