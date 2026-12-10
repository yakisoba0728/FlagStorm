/**
 * 하이브리드 크로스 모드 집계 순수 단위 테스트 (DB 불필요 — M4 §7.1).
 * 대상: aggregateTeamPhases(전략 4종), normalizePhaseTotal,
 * aggregateLeaderboard(FR-G3 동점 체인), applyQualifierCutoff(진출 판정).
 */
import { describe, expect, it } from 'vitest';
import type { PhaseAggregateInput } from '../../src/engines/hybrid.js';
import {
  aggregateLeaderboard,
  aggregateTeamPhases,
  applyQualifierCutoff,
  defaultWeightForStrategy,
  normalizePhaseTotal,
} from '../../src/engines/hybrid.js';

// ── 정규화 ────────────────────────────────────────────

describe('normalizePhaseTotal', () => {
  it('percent_of_max: floor(total × 100 / phaseMax)', () => {
    expect(normalizePhaseTotal(450, 'percent_of_max', 500)).toBe(90);
    expect(normalizePhaseTotal(455, 'percent_of_max', 500)).toBe(91); // floor(91.0)=91
    expect(normalizePhaseTotal(100, 'percent_of_max', 300)).toBe(33); // floor(33.33)
  });

  it('phaseMax 누락/0/음수면 원점수 폴백 (문서화된 결정)', () => {
    expect(normalizePhaseTotal(450, 'percent_of_max', undefined)).toBe(450);
    expect(normalizePhaseTotal(450, 'percent_of_max', null)).toBe(450);
    expect(normalizePhaseTotal(450, 'percent_of_max', 0)).toBe(450);
    expect(normalizePhaseTotal(450, 'percent_of_max', -10)).toBe(450);
  });

  it('normalize 미지정 = none (원점수)', () => {
    expect(normalizePhaseTotal(450)).toBe(450);
    expect(normalizePhaseTotal(450, 'none', 500)).toBe(450);
  });
});

describe('defaultWeightForStrategy', () => {
  it('전략별 기본 가중치', () => {
    expect(defaultWeightForStrategy('sum')).toBe(1);
    expect(defaultWeightForStrategy('carry_forward')).toBe(1);
    expect(defaultWeightForStrategy('weighted')).toBe(100);
    expect(defaultWeightForStrategy('replacement')).toBe(0); // 무시됨 — 문서화
  });
});

// ── 집계 전략 4종 ─────────────────────────────────────

describe('aggregateTeamPhases — 전략 4종', () => {
  it('sum: Σ phaseTotal × weight (기본 가중치 1)', () => {
    const phases: PhaseAggregateInput[] = [
      { phaseKey: 'qualifier', total: 800 },
      { phaseKey: 'finals', total: 900 },
    ];
    const result = aggregateTeamPhases('team-1', phases, 'sum');
    expect(result.total).toBe(1700);
    expect(result.phases.map((p) => p.contribution)).toEqual([800, 900]);
  });

  it('sum: 명시적 가중치는 곱셈 계수', () => {
    const phases: PhaseAggregateInput[] = [
      { phaseKey: 'p1', total: 100, weight: 2 },
      { phaseKey: 'p2', total: 200, weight: 3 },
    ];
    expect(aggregateTeamPhases('t', phases, 'sum').total).toBe(800); // 100×2 + 200×3
  });

  it('weighted: 예선 40% + 본선 60% (FR-H2 예시, 정수 나눗셈 floor)', () => {
    const phases: PhaseAggregateInput[] = [
      { phaseKey: 'qualifier', total: 800, weight: 40 },
      { phaseKey: 'finals', total: 900, weight: 60 },
    ];
    // floor((800×40 + 900×60) / 100) = floor(86000/100) = 860
    expect(aggregateTeamPhases('t', phases, 'weighted').total).toBe(860);
  });

  it('weighted: floor 내림 — 소수점 버림', () => {
    // floor((125×30)/100) = floor(37.5) = 37
    const phases: PhaseAggregateInput[] = [{ phaseKey: 'p', total: 125, weight: 30 }];
    expect(aggregateTeamPhases('t', phases, 'weighted').total).toBe(37);
  });

  it('weighted: 가중치 미지정 = 기본 100 → 총점 = Σ 페이즈 점수', () => {
    const phases: PhaseAggregateInput[] = [
      { phaseKey: 'p1', total: 300 },
      { phaseKey: 'p2', total: 400 },
    ];
    // floor((300×100 + 400×100)/100) = 700
    expect(aggregateTeamPhases('t', phases, 'weighted').total).toBe(700);
  });

  it('carry_forward: 최종 = 전 페이즈 합 + 경계 누적값 (단조)', () => {
    const phases: PhaseAggregateInput[] = [
      { phaseKey: 'p1', total: 100 },
      { phaseKey: 'p2', total: 200 },
      { phaseKey: 'p3', total: 300 },
    ];
    const result = aggregateTeamPhases('t', phases, 'carry_forward');
    expect(result.total).toBe(600);
    expect(result.phases.map((p) => p.cumulative)).toEqual([100, 300, 600]);
  });

  it('carry_forward: 누적값은 비음 점수에서 단조 증가', () => {
    const phases: PhaseAggregateInput[] = [
      { phaseKey: 'p1', total: 50, weight: 2 },
      { phaseKey: 'p2', total: 80, weight: 1 },
    ];
    const result = aggregateTeamPhases('t', phases, 'carry_forward');
    // 기여분 100, 80 → 누적 100, 180
    expect(result.phases.map((p) => p.cumulative)).toEqual([100, 180]);
    expect(result.total).toBe(180);
  });

  it('replacement: 마지막 페이즈 점수만 (이전 페이즈는 진출 판정용)', () => {
    const phases: PhaseAggregateInput[] = [
      { phaseKey: 'qualifier', total: 800 },
      { phaseKey: 'finals', total: 900 },
      { phaseKey: 'grand_final', total: 950 },
    ];
    expect(aggregateTeamPhases('t', phases, 'replacement').total).toBe(950);
  });

  it('replacement: 정규화와 결합 — 마지막 페이즈의 정규화 점수', () => {
    const phases: PhaseAggregateInput[] = [
      { phaseKey: 'p1', total: 100 },
      { phaseKey: 'p2', total: 450, normalize: 'percent_of_max', phaseMax: 500 },
    ];
    // p2 정규화 = floor(450×100/500) = 90
    expect(aggregateTeamPhases('t', phases, 'replacement').total).toBe(90);
  });

  it('정규화 percent_of_max가 sum 집계에 반영된다', () => {
    const phases: PhaseAggregateInput[] = [
      { phaseKey: 'ad', total: 1200, normalize: 'percent_of_max', phaseMax: 1500 },
      { phaseKey: 'jeopardy', total: 700 },
    ];
    // ad 정규화 = floor(1200×100/1500) = 80 → 80 + 700 = 780
    const result = aggregateTeamPhases('t', phases, 'sum');
    expect(result.total).toBe(780);
    expect(result.phases[0]?.normalizedTotal).toBe(80);
    expect(result.phases[1]?.normalizedTotal).toBe(700);
  });

  it('빈 페이즈 배열 → 총점 0 (모든 전략)', () => {
    for (const strategy of ['sum', 'weighted', 'carry_forward', 'replacement'] as const) {
      const result = aggregateTeamPhases('t', [], strategy);
      expect(result.total).toBe(0);
      expect(result.phases).toEqual([]);
    }
  });

  it('음수 페이즈 점수(페널티)도 수식에 그대로 반영', () => {
    const phases: PhaseAggregateInput[] = [
      { phaseKey: 'p1', total: 500 },
      { phaseKey: 'p2', total: -120 },
    ];
    expect(aggregateTeamPhases('t', phases, 'sum').total).toBe(380);
  });
});

// ── 리더보드 순위화 (FR-G3 동점 체인) ─────────────────

describe('aggregateLeaderboard — FR-G3 동점 체인', () => {
  const team = (
    teamId: string,
    total: number,
    extra: Partial<{ submissionCount: number; firstAchievedAt: string; firstBloods: number }> = {},
  ) => ({ teamId, total, phases: [{ phaseKey: 'p', total }], ...extra });

  it('총점 내림차순 + 경쟁 순위 ("1224")', () => {
    const result = aggregateLeaderboard(
      [team('c', 300), team('a', 500), team('b', 400)],
      'sum',
    );
    expect(result.map((e) => [e.teamId, e.rank, e.total])).toEqual([
      ['a', 1, 500],
      ['b', 2, 400],
      ['c', 3, 300],
    ]);
  });

  it('총점 동률 → 같은 rank 공유, 다음 팀 순위는 +1', () => {
    const result = aggregateLeaderboard(
      [team('a', 400), team('b', 500), team('c', 400), team('d', 200)],
      'sum',
    );
    expect(result.map((e) => [e.teamId, e.rank])).toEqual([
      ['b', 1],
      ['a', 2],
      ['c', 2],
      ['d', 4],
    ]);
  });

  it('총점 동률이면 제출 수 많은 팀이 앞선다 (FR-G3 체인 2단계)', () => {
    const result = aggregateLeaderboard(
      [
        { ...team('fewer', 400), submissionCount: 3 },
        { ...team('more', 400), submissionCount: 7 },
      ],
      'sum',
    );
    expect(result.map((e) => e.teamId)).toEqual(['more', 'fewer']);
  });

  it('제출 수도 동률이면 최초 달성 빠른 팀이 앞선다 (체인 3단계)', () => {
    const result = aggregateLeaderboard(
      [
        { ...team('late', 400), submissionCount: 5, firstAchievedAt: '2026-12-20T10:00:00Z' },
        { ...team('early', 400), submissionCount: 5, firstAchievedAt: '2026-12-20T09:30:00Z' },
      ],
      'sum',
    );
    expect(result.map((e) => e.teamId)).toEqual(['early', 'late']);
  });

  it('최초 달성 시간도 같으면 FB 수 많은 팀이 앞선다 (체인 4단계)', () => {
    const result = aggregateLeaderboard(
      [
        { ...team('fb1', 400), firstBloods: 1 },
        { ...team('fb3', 400), firstBloods: 3 },
      ],
      'sum',
    );
    expect(result.map((e) => e.teamId)).toEqual(['fb3', 'fb1']);
  });

  it('체인 전체가 같으면 teamId 오름차순 (결정적 최종 tie-break)', () => {
    const result = aggregateLeaderboard(
      [team('zeta', 400), team('alpha', 400)],
      'sum',
    );
    expect(result.map((e) => e.teamId)).toEqual(['alpha', 'zeta']);
  });

  it('입력 순서가 결과에 영향 없다 (결정성)', () => {
    const inputs = [team('a', 500), team('b', 500), team('c', 300)];
    const forward = aggregateLeaderboard(inputs, 'weighted');
    const backward = aggregateLeaderboard([...inputs].reverse(), 'weighted');
    expect(forward.map((e) => e.teamId)).toEqual(backward.map((e) => e.teamId));
  });

  it('집계 전략이 리더보드 총점에 반영된다 (weighted)', () => {
    const result = aggregateLeaderboard(
      [
        {
          teamId: 'a',
          phases: [
            { phaseKey: 'q', total: 800, weight: 40 },
            { phaseKey: 'f', total: 900, weight: 60 },
          ],
        },
        { teamId: 'b', phases: [{ phaseKey: 'q', total: 1000, weight: 40 }] },
      ],
      'weighted',
    );
    // a: floor((800×40+900×60)/100)=860, b: floor(1000×40/100)=400
    expect(result.map((e) => [e.teamId, e.rank, e.total])).toEqual([
      ['a', 1, 860],
      ['b', 2, 400],
    ]);
  });
});

// ── 진출 판정 (qualifier cutoff) ──────────────────────

describe('applyQualifierCutoff', () => {
  const ranked = (
    entries: Array<[string, number, number]>, // [teamId, rank, total]
  ) => entries.map(([teamId, rank, total]) => ({ teamId, rank, total }));

  it('qualifier 미제공 → 전원 진출', () => {
    const result = applyQualifierCutoff(ranked([['a', 1, 500], ['b', 2, 300]]));
    expect(result.every((r) => r.advanced)).toBe(true);
  });

  it('advanceTopN: 상위 N팀 진출', () => {
    const result = applyQualifierCutoff(
      ranked([['a', 1, 500], ['b', 2, 400], ['c', 3, 300], ['d', 4, 200]]),
      { advanceTopN: 2 },
    );
    expect(result.map((r) => [r.teamId, r.advanced])).toEqual([
      ['a', true],
      ['b', true],
      ['c', false],
      ['d', false],
    ]);
  });

  it('동점 경계: 같은 rank의 동률 팀은 모두 진출', () => {
    // a,b 동점 → rank 1 공유, c는 rank 3 — advanceTopN=2면 a,b 진출
    const result = applyQualifierCutoff(
      ranked([['a', 1, 500], ['b', 1, 500], ['c', 3, 300]]),
      { advanceTopN: 2 },
    );
    expect(result.map((r) => [r.teamId, r.advanced])).toEqual([
      ['a', true],
      ['b', true],
      ['c', false],
    ]);
  });

  it('advancePercent: 상위 비율 (floor, 최소 1)', () => {
    // 5팀 × 50% → floor(2.5) = 2명
    const result = applyQualifierCutoff(
      ranked([['a', 1, 0], ['b', 2, 0], ['c', 3, 0], ['d', 4, 0], ['e', 5, 0]]),
      { advancePercent: 50 },
    );
    expect(result.filter((r) => r.advanced).map((r) => r.teamId)).toEqual(['a', 'b']);
    // 10% × 5팀 = 0.5 → floor 0 → 최소 1명
    const one = applyQualifierCutoff(
      ranked([['a', 1, 0], ['b', 2, 0]]),
      { advancePercent: 10 },
    );
    expect(one.filter((r) => r.advanced).map((r) => r.teamId)).toEqual(['a']);
  });

  it('minPoints: 병행 사용 — 순위 조건과 AND 결합', () => {
    const result = applyQualifierCutoff(
      ranked([['a', 1, 800], ['b', 2, 100], ['c', 3, 50]]),
      { advanceTopN: 2, minPoints: 200 },
    );
    expect(result.map((r) => [r.teamId, r.advanced])).toEqual([
      ['a', true],  // rank ≤ 2 ✓, 점수 ≥ 200 ✓
      ['b', false], // rank ≤ 2 ✓, 점수 < 200 ✗
      ['c', false],
    ]);
  });

  it('advanceTopN + advancePercent 동시 지정 → 둘 다 통과해야 진출 (AND)', () => {
    const result = applyQualifierCutoff(
      ranked([['a', 1, 0], ['b', 2, 0], ['c', 3, 0], ['d', 4, 0]]),
      { advanceTopN: 3, advancePercent: 50 }, // percentCutoff = floor(4×50/100) = 2
    );
    expect(result.map((r) => [r.teamId, r.advanced])).toEqual([
      ['a', true],
      ['b', true],
      ['c', false], // rank 3 > percentCutoff 2
      ['d', false],
    ]);
  });

  it('빈 입력 → 빈 결과 (예외 없음)', () => {
    expect(applyQualifierCutoff([], { advanceTopN: 5 })).toEqual([]);
    expect(applyQualifierCutoff([])).toEqual([]);
  });
});