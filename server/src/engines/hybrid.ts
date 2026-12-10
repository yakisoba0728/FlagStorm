/**
 * 하이브리드 크로스 모드 집계 — 순수 함수 모듈 (M4 §3.3, FR-H2/FR-H5/FR-H6).
 *
 * 하이브리드는 네이티브 모드 엔진이 아니라 페이즈 오케스트레이터다 (M4 §3.1):
 * 각 페이즈는 jeopardy | attack_defense | koth 중 하나를 바인딩하고, 이 모듈이
 * 페이즈 결과를 크로스 모드 총점으로 환산한다. 페이즈 점수 자체는 시간 창 원장
 * 폴드의 파생물(ADR-004 불변식)이며, 이 모듈은 DB/부수효과 없이 동작한다
 * (ledger/types.ts FoldFn 순수 함수 패턴과 동일 원칙).
 *
 * 집계 전략 4종 (FR-H5):
 * - sum:           최종 = Σ phaseTotal_i × weight_i (weight 기본 1)
 * - weighted:      최종 = floor(Σ phaseTotal_i × weight_i / 100) — 정수 나눗셈
 * - carry_forward: 최종 = 전 페이즈 합 (수식은 sum과 같으나, 런타임 리더보드가
 *                  페이즈 경계에서도 단조 누적되도록 경계 누적값(cumulative)을
 *                  함께 반환 — 진출 판정·집계가 누적값을 사용한다는 시맨틱 차이)
 * - replacement:   최종 = 마지막 완료 페이즈의 점수만 (이전 페이즈는 진출 판정용)
 *
 * 정규화 (normalize: 'percent_of_max'):
 *   집계 전 phaseTotal' = floor(phaseTotal × 100 / phaseMax)
 * phaseMax는 페이즈 구간 원장의 이론적 최대가 아닌 관측 최대 팀 점수로 결정
 *된다 (결정적·재현 가능 — 스냅샷에 기록, M4 §3.3/§9.5). phaseMax가 없거나
 * 0 이하이면 원점수를 그대로 사용한다 (문서화된 폴백).
 *
 * 동점 처리: FR-G3 체인 재사용 — 총점 → 제출 수 → 최초 달성 시간 → FB 수.
 * 체인 전체에서도 동률이면 같은 rank를 공유한다 (경쟁 순위, "1224" 방식).
 */
import type { AggregateStrategy, PhaseQualifierConfig } from '@flagstorm/shared';

/** 페이즈별 정규화 옵션 (PhaseScoringConfig.normalize와 동일 열거형) */
export type PhaseNormalization = 'none' | 'percent_of_max';

/** 집계 가능한 전략 (AggregateStrategy와 동일 열거형 — 공유 타입 재사용) */
export type { AggregateStrategy };

/** 페이즈 점수 집계 입력 (팀 1명의 페이즈별 결과) */
export interface PhaseAggregateInput {
  /** 페이즈 식별자 (출력 참조/순서 유지용 — slug 또는 order 문자열) */
  phaseKey: string;
  /** 페이즈 원장 폴드 총점 (음수 = 페널티 포함 허용) */
  total: number;
  /**
   * 가중치 — 전략별 기본값: sum/carry_forward는 1(곱셈 계수),
   * weighted는 100(정수 %), replacement에서는 무시된다.
   */
  weight?: number;
  /** 정규화 (기본 'none') */
  normalize?: PhaseNormalization;
  /** 관측 최대 팀 점수 — normalize 'percent_of_max'일 때 사용 */
  phaseMax?: number | null;
}

/** 페이즈별 집계 결과 (가중/정규화 반영 내역) */
export interface PhaseContribution {
  phaseKey: string;
  /** 정규화 후 페이즈 점수 (정규화 미적용이면 원점수와 동일) */
  normalizedTotal: number;
  /**
   * 가중 반영 기여분 — sum/carry_forward/weighted에서는 normalizedTotal ×
   * weight, replacement에서는 normalizedTotal (가중치 무시).
   */
  contribution: number;
  /** carry_forward 전용: 페이즈 경계 누적 총점 (경계까지의 기여분 합) */
  cumulative?: number;
}

/** 팀 1명의 크로스 모드 집계 결과 */
export interface TeamAggregate {
  teamId: string;
  /** 최종 집계 점수 (전략별 수식 참조) */
  total: number;
  /** 입력 순서 유지된 페이즈별 기여 (빈 배열 가능 — 빈 페이즈 집합은 총점 0) */
  phases: PhaseContribution[];
}

/** FR-G3 동점 체인 데이터 (선택 필드 — 누락 시 0/null 폴백) */
export interface RankableTeam {
  /** 제출 수 (총점 다음 tie-break, 많을수록 우선) */
  submissionCount?: number;
  /** 최초 달성 시간 ISO (제출 수 다음 tie-break, 빠를수록 우선) */
  firstAchievedAt?: string | null;
  /** 퍼스트 블러드 수 (최초 달성 시간 다음 tie-break, 많을수록 우선) */
  firstBloods?: number;
}

/** 리더보드 집계 입력 — 팀 식별 + FR-G3 체인 데이터 + 페이즈 점수 */
export interface TeamAggregateInput extends RankableTeam {
  teamId: string;
  /**
   * 집계 대상 페이즈 — 완료(completed)된 페이즈만 호출자가 전달한다.
   * skipped/upcoming 페이즈는 집계에서 제외가 호출자 책임 (문서화된 계약).
   * 배열 순서 = 페이즈 순서 (replacement의 "마지막 페이즈" 판정 기준).
   */
  phases: PhaseAggregateInput[];
}

/** 순위가 붙은 팀 집계 결과 */
export interface RankedTeamAggregate extends TeamAggregate, RankableTeam {
  /** 경쟁 순위 (1부터, 전체 체인 동률이면 동일 rank 공유) */
  rank: number;
}

/**
 * 페이즈 점수 정규화 (M4 §3.3).
 * percent_of_max: floor(total × 100 / phaseMax) — 관측 최대 기준 백분율.
 * phaseMax 누락/비유한/0 이하이면 원점수 폴백 (문서화된 결정).
 * 비유한 total은 0으로 취급 — NaN이 집계 전체로 전파되는 것을 차단
 * (M4/scoring-b, 스펙 §7 NaN 엣지).
 */
export function normalizePhaseTotal(
  total: number,
  normalize: PhaseNormalization = 'none',
  phaseMax?: number | null,
): number {
  const safeTotal = Number.isFinite(total) ? total : 0;
  if (normalize !== 'percent_of_max') return safeTotal;
  // 비유한 phaseMax는 `<= 0` 비교를 통과하지 못한다(NaN <= 0 === false) —
  // Number.isFinite로 별도 가드해야 폴백이 결정적이다.
  if (
    phaseMax === undefined ||
    phaseMax === null ||
    !Number.isFinite(phaseMax) ||
    phaseMax <= 0
  ) {
    return safeTotal;
  }
  return Math.floor((safeTotal * 100) / phaseMax);
}

/** 전략별 기본 가중치 — sum/carry_forward: 1, weighted: 100, replacement: 0(무시) */
export function defaultWeightForStrategy(strategy: AggregateStrategy): number {
  switch (strategy) {
    case 'weighted':
      return 100;
    case 'replacement':
      return 0; // 사용되지 않음 — replacement에서는 가중치 무시 (문서화)
    case 'sum':
    case 'carry_forward':
      return 1;
  }
}

/**
 * 팀 1명의 페이즈 점수를 집계 전략으로 환산한다 (순수 함수).
 *
 * 수식 (M4 §3.3):
 * - sum:           total = Σ (normalizedTotal_i × weight_i)
 * - weighted:      total = floor(Σ (normalizedTotal_i × weight_i) / 100)
 * - carry_forward: total = Σ (normalizedTotal_i × weight_i) — sum과 동일 수식,
 *                  추가로 경계 누적값 cumulative를 반환 (런타임 단조 누적)
 * - replacement:   total = 마지막 페이즈의 normalizedTotal (가중치 무시)
 *
 * 빈 페이즈 배열 → 총점 0, contributions 빈 배열.
 */
export function aggregateTeamPhases(
  teamId: string,
  phases: PhaseAggregateInput[],
  strategy: AggregateStrategy,
): TeamAggregate {
  const contributions: PhaseContribution[] = [];
  let runningSum = 0;

  for (const phase of phases) {
    const normalizedTotal = normalizePhaseTotal(
      phase.total,
      phase.normalize ?? 'none',
      phase.phaseMax,
    );

    let contribution: number;
    if (strategy === 'replacement') {
      // replacement: 가중치 무시 — 페이즈 점수 자체가 기여분
      contribution = normalizedTotal;
    } else {
      // 비유한 가중치는 전략 기본값으로 폴백 (NaN 전파 방지 — M4/scoring-b).
      // 명시적 유한 가중치(0 포함)는 그대로 사용된다 (?? 시맨틱 유지).
      const rawWeight = phase.weight;
      const weight =
        rawWeight !== undefined && Number.isFinite(rawWeight)
          ? rawWeight
          : defaultWeightForStrategy(strategy);
      contribution = normalizedTotal * weight;
    }
    runningSum += contribution;

    const entry: PhaseContribution = { phaseKey: phase.phaseKey, normalizedTotal, contribution };
    if (strategy === 'carry_forward') {
      // 페이즈 경계 누적 총점 — 런타임 리더보드가 경계에서도 단조 누적되도록
      entry.cumulative = runningSum;
    }
    contributions.push(entry);
  }

  let total: number;
  switch (strategy) {
    case 'sum':
    case 'carry_forward':
      total = runningSum;
      break;
    case 'weighted':
      // 정수 나눗셈, floor (M4 §3.3)
      total = Math.floor(runningSum / 100);
      break;
    case 'replacement':
      // 마지막 완료 페이즈의 점수만 — 빈 배열이면 0
      total = contributions.length > 0
        ? contributions[contributions.length - 1].normalizedTotal
        : 0;
      break;
  }

  return { teamId, total, phases: contributions };
}

/**
 * FR-G3 동점 체인 비교기 (M4 §3.3): 총점 → 제출 수 → 최초 달성 시간 → FB 수.
 * 내림차순 의미: 점수 많은 쪽, 제출 많이 한 쪽, 먼저 달성한 쪽, FB 많이 한 쪽.
 * 체인 전체 비교는 동률 내 결정적 표시 순서를 만들고, 최종 tie-break는
 * teamId 오름차순(로케일 무관)이다. rank 부여(동점 공유)는 총점 기준으로
 * aggregateLeaderboard에서 별도 수행한다.
 */
/**
 * ISO 문자열을 타임스탬프로 파싱한다. 미지정/파싱 실패(잘못된 문자열)는
 * POSITIVE_INFINITY(체인에서 후순위)로 폴백한다 — Date.parse의 NaN이
 * 비교기에서 NaN을 반환해 정렬 비결정성이 되는 것을 막는다 (스펙 §7 NaN).
 */
function parseAchievedAt(iso: string | null | undefined): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/** 체인 필드의 비유한 값(NaN/Infinity)은 폴백으로 대체 — 비교기 NaN 방지 */
function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function compareFRG3(a: RankedTeamAggregate, b: RankedTeamAggregate): number {
  // total은 aggregateTeamPhases가 유한으로 보장 (비유한 입력 → 0 폴백)
  if (a.total !== b.total) return b.total - a.total;
  const subA = finiteOr(a.submissionCount, 0);
  const subB = finiteOr(b.submissionCount, 0);
  if (subA !== subB) return subB - subA;
  const timeA = parseAchievedAt(a.firstAchievedAt);
  const timeB = parseAchievedAt(b.firstAchievedAt);
  if (Number.isFinite(timeA) !== Number.isFinite(timeB)) {
    // 유한 시각이 우선 (미달성은 뒤로)
    return Number.isFinite(timeA) ? -1 : 1;
  }
  if (timeA !== timeB) return timeA - timeB;
  const fbA = finiteOr(a.firstBloods, 0);
  const fbB = finiteOr(b.firstBloods, 0);
  if (fbA !== fbB) return fbB - fbA;
  // 최종 결정적 tie-break: teamId 오름차순 (코드포인트 — 로케일 무관)
  return a.teamId < b.teamId ? -1 : a.teamId > b.teamId ? 1 : 0;
}

/**
 * 리더보드 집계 — 팀별 페이즈 점수를 집계하고 순위화한다 (순수 함수).
 * 입력 순서는 결과 순서에 영향 없다 (정렬 전순서가 결정적).
 *
 * 경쟁 순위 ("1224"): 총점이 같으면 동일 rank를 공유하고 다음 팀의 순위는
 * 그 자리에 +1 뛴다 (동점 팀이 rank 2면 다음 팀은 rank 3). FR-G3 체인
 * (총점→제출 수→최초 달성 시간→FB 수→teamId)은 동률 내 결정적 표시 순서만
 * 결정한다 — M4 §3.3 동점 처리.
 */
export function aggregateLeaderboard(
  inputs: TeamAggregateInput[],
  strategy: AggregateStrategy,
): RankedTeamAggregate[] {
  const aggregated: RankedTeamAggregate[] = inputs.map((input) => {
    const { teamId, phases, ...rankable } = input;
    const agg = aggregateTeamPhases(teamId, phases, strategy);
    return { ...agg, ...rankable, rank: 0 };
  });

  const sorted = [...aggregated].sort(compareFRG3);

  let rank = 0;
  let prevTotal: number | null = null;
  return sorted.map((entry, index) => {
    // 총점 동률이면 이전 항목과 동일 rank 공유 (경쟁 순위)
    if (prevTotal === null || entry.total !== prevTotal) {
      rank = index + 1;
    }
    prevTotal = entry.total;
    return { ...entry, rank };
  });
}

/** 진출 판정 입력 (순위 붙은 페이즈 결과) */
export interface QualifierInput {
  teamId: string;
  rank: number;
  /** 페이즈 점수 (minPoints 조건 비교 대상) */
  total: number;
}

/** 진출 판정 결과 */
export interface QualifierResult {
  teamId: string;
  rank: number;
  total: number;
  advanced: boolean;
}

/**
 * 진출 판정 (qualifier cutoff — M4 §3.3, FR-H5).
 *
 * 세 조건은 AND로 결합된다 (병행 사용 가능):
 * - advanceTopN: rank ≤ N
 * - advancePercent: rank ≤ max(1, floor(팀 수 × percent / 100))
 * - minPoints: 페이즈 점수 ≥ minPoints
 *
 * qualifier 미제공(undefined) → 전원 진출 (M4 최소 범위 기본값 — 진출 조건
 * 미달 팀도 다음 페이즈에 참여하되 순위만 반영, 오케스트레이터가 기록).
 * 동점은 rank 기반 판정이므로 동일 rank 팀은 동일 결과를 받는다.
 */
export function applyQualifierCutoff(
  entries: QualifierInput[],
  qualifier?: PhaseQualifierConfig,
): QualifierResult[] {
  if (!qualifier) {
    return entries.map((entry) => ({ ...entry, advanced: true }));
  }
  const { advanceTopN, advancePercent, minPoints } = qualifier;
  const teamCount = entries.length;
  const percentCutoff =
    advancePercent !== undefined
      ? Math.max(1, Math.floor((teamCount * advancePercent) / 100))
      : undefined;

  return entries.map((entry) => {
    const byTopN = advanceTopN === undefined || entry.rank <= advanceTopN;
    const byPercent =
      percentCutoff === undefined || entry.rank <= percentCutoff;
    const byMinPoints = minPoints === undefined || entry.total >= minPoints;
    return { ...entry, advanced: byTopN && byPercent && byMinPoints };
  });
}