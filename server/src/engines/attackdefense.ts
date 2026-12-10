/**
 * Attack & Defense 네이티브 채점 엔진 (순수 함수 — DB/부수효과 없음, FR-A1..A13).
 *
 * 이 모듈은 도메인 입력을 받아 채점 이벤트 초안(ScoringEventDraft)을 계산한다.
 * 영속화는 호출자(API/워커 계층)의 책임이며, 초안은 결정적 멱등성 키를 가진다
 * (같은 입력 → 같은 키, ADR-004).
 *
 * 틱 모델 (FR-A2/A5/A10/A13):
 * - 헬스 체커는 HealthCheckConfig(http/tcp)에 따라 result.ok를 계산한다.
 *   이 모듈의 evaluateHealthCheck는 K-of-N(기본 2-of-3) 규칙으로 결정적
 *  (up/down) 상태 판정만 담당하며, 체커 자체는 여기에 포함되지 않는다.
 * - 방어 점수는 결정적 'up' 틱마다 `방어 점수율 × 체크 주기 × 방어 가중치`로
 *   누적되고, 다운타임 페널티는 이벤트 옵션(FR-A5)이다.
 * - 공격 점수는 제출 단위로 1회(challenge 제출 멱등) 지급된다 (FR-A3/A4).
 */
import type { HealthCheckConfig } from '@flagstorm/shared';
import type { ScoringEventDraft } from '../ledger/types.js';

// ─────────────────────────────────────────────
// 헬스체크 K-of-N 상수 (FR-A10)
// ─────────────────────────────────────────────

/**
 * 결정적 상태 판정에 필요한 연속 동일 결과 수 K (기본 2).
 * 예: K=2면 "성공 2연속 → up", "실패 2연속 → down".
 */
export const HEALTH_CHECK_DEFAULT_K = 2;

/**
 * 플래키 판정에 참조하는 최근 결과 창 크기 N (기본 3, "2-of-3" 규칙).
 * K는 결정성을, N은 방향성 판정(성공/실패 우세 비교)에 사용된다.
 */
export const HEALTH_CHECK_DEFAULT_N = 3;

/** 헬스체크 상태 — flaky_* 는 "아직 결정적이지 않음"을 의미 */
export type HealthState = 'up' | 'down' | 'flaky_up' | 'flaky_down';

/** 단일 헬스체크 결과 (호출자의 체커가 계산한 원시 결과) */
export interface HealthCheckResult {
  ok: boolean;
  /** http: 응답 상태 코드 (선택) */
  status?: number;
  /** http: 응답 본문 (선택) */
  body?: string;
  /** tcp: 연결 성공 여부 (선택) */
  tcpConnected?: boolean;
}

/** evaluateHealthCheck 반환 — 상태 + 현재 연속 카운트 */
export interface HealthCheckEvaluation {
  state: HealthState;
  /** 현재 성공 연속 횟수 (실패 중이면 0) */
  consecutiveOk: number;
  /** 현재 실패 연속 횟수 (성공 중이면 0) */
  consecutiveFail: number;
}

/**
 * 헬스체크 결과를 K-of-N 규칙으로 평가한다 (FR-A10).
 *
 * 시맨틱:
 * - `history`는 현재 결과 **이전**의 최근 결과 목록(과거→현재 순서, 현재 미포함).
 *   현재 결과는 `result`로 전달된다.
 * - 연속 성공/실패 스텔러트를 시퀀스 끝에서 계산한다
 *   (시퀀스 = [...history의 ok, result.ok]).
 * - 상태 전이는 **K개 연속 동일 결과**에서만 일어난다:
 *   - 성공 스텔러트 ≥ K → 'up'
 *   - 실패 스텔러트 ≥ K → 'down'
 *   - 그 외에는 방향에 따라 'flaky_up' / 'flaky_down' (아직 결정적 아님).
 *     방향: 최근 N(HEALTH_CHECK_DEFAULT_N) 창의 성공/실패 수 비교,
 *     동점이면 현재 결과 방향으로 결정.
 * - 체커 원시 필드(status/body/tcpConnected)의 해석은 호출자의 체커 책임이며,
 *   이 순수 상태 머신은 체커가 설정(config)에 따라 계산한 `result.ok`를
 *   소비한다. config는 체크 타입별 플래키 조정(예: tcp는 더 관대한 K)을 위한
 *   futuro 확장 지점으로 유지된다 — v1 상태 머신은 체크 타입과 무관하다.
 *
 * 결정적: 같은 입력 → 같은 출력 (부수효과 없음).
 */
export function evaluateHealthCheck(
  config: HealthCheckConfig,
  result: HealthCheckResult,
  history: Array<{ ok: boolean }>,
): HealthCheckEvaluation {
  // 시퀀스 = 과거 이력 + 현재 결과 (과거→현재)
  const outcomes: boolean[] = [...history.map((h) => h.ok), result.ok];

  // 끝에서부터의 연속 스텔러트 계산
  let consecutiveOk = 0;
  let consecutiveFail = 0;
  for (let i = outcomes.length - 1; i >= 0; i--) {
    const ok = outcomes[i]!;
    if (ok && consecutiveFail === 0) consecutiveOk++;
    else if (!ok && consecutiveOk === 0) consecutiveFail++;
    else break;
  }

  // 최근 N 창 (방향성 판정용)
  const window = outcomes.slice(Math.max(0, outcomes.length - HEALTH_CHECK_DEFAULT_N));
  const windowOk = window.filter(Boolean).length;
  const windowFail = window.length - windowOk;

  let state: HealthState;
  if (consecutiveOk >= HEALTH_CHECK_DEFAULT_K) {
    state = 'up';
  } else if (consecutiveFail >= HEALTH_CHECK_DEFAULT_K) {
    state = 'down';
  } else if (windowOk > windowFail) {
    state = 'flaky_up';
  } else if (windowFail > windowOk) {
    state = 'flaky_down';
  } else {
    // 동점 — 현재 결과 방향으로 결정
    state = result.ok ? 'flaky_up' : 'flaky_down';
  }

  return { state, consecutiveOk, consecutiveFail };
}

// ─────────────────────────────────────────────
// 방어 점수 / 다운타임 페널티 (FR-A2/A5/A13)
// ─────────────────────────────────────────────

/** computeDefenseTickEvents 입력 — 서비스는 공유 Service 엔티티가 구조적으로 만족 */
export interface DefenseTickInput {
  eventId: string;
  teamId: string;
  service: { id: string; name: string; weights: { attack: number; defense: number } };
  /** 헬스체크 주기(초) — 이벤트 설정 AttackDefenseEventConfig.checkIntervalSec */
  checkIntervalSec: number;
  /** 방어 점수율(초당) — 이벤트 설정 AttackDefenseEventConfig.defenseRatePerSec */
  defenseRatePerSec: number;
  /**
   * 마지막 **결정적** 체크 결과:
   * - true: 결정적 'up' (evaluateHealthCheck의 'up' 전달)
   * - false: 결정적 'down'
   * - null: 아직 결정적 체크 없음 (flaky 단계 포함) → 이벤트 없음
   */
  lastCheckOk: boolean | null;
  /** 채점 시점 — tickTs = floor(now/checkIntervalSec)*checkIntervalSec (결정적) */
  now: Date;
  /** 옵션: 분당 다운타임 페널티 (FR-A5). 미설정/0이면 페널티 이벤트 없음 */
  downtimePenaltyPerMin?: number;
}

/**
 * 방어 틱당 채점 이벤트를 계산한다 (FR-A2/A5).
 *
 * 생성 규칙:
 * - `lastCheckOk === true` (결정적 up): AD_DEFENSE_POINT 1건.
 *   delta = floor(defenseRatePerSec × checkIntervalSec × weights.defense),
 *   키 `ad_def:{serviceId}:{tickTs}`.
 * - `lastCheckOk === false` (결정적 down) && downtimePenaltyPerMin 설정(>0):
 *   AD_DOWNTIME_PENALTY 1건. delta = −floor(downtimePenaltyPerMin ×
 *   checkIntervalSec / 60), 키 `ad_pen:{serviceId}:{tickTs}`.
 * - `lastCheckOk === null` 또는 페널티 미설정: 빈 배열.
 *
 * 멱등성: tickTs는 `now`가 아니라 체크 주기 경계에 정렬되므로, 같은 틱 창
 * 안의 임의 `now`라도 동일 키·동일 delta가 생성된다 (재시도/리플레이 안전).
 *
 * 방어: checkIntervalSec가 비유한/0 이하이거나 now가 Invalid Date면 빈 배열
 * (예외 던지지 않음).
 */
export function computeDefenseTickEvents(input: DefenseTickInput): ScoringEventDraft[] {
  const { eventId, teamId, service, checkIntervalSec, defenseRatePerSec, lastCheckOk, now } = input;

  if (
    !Number.isFinite(checkIntervalSec) ||
    checkIntervalSec <= 0 ||
    Number.isNaN(now.getTime())
  ) {
    return [];
  }

  const nowSec = now.getTime() / 1000;
  const tickTs = Math.floor(nowSec / checkIntervalSec) * checkIntervalSec;

  if (lastCheckOk === true) {
    const delta = Math.floor(defenseRatePerSec * checkIntervalSec * service.weights.defense);
    return [
      {
        eventId,
        teamId,
        type: 'AD_DEFENSE_POINT',
        source: 'native',
        pointsDelta: delta,
        idempotencyKey: `ad_def:${service.id}:${tickTs}`,
        subject: {
          mode: 'attack_defense',
          serviceId: service.id,
          serviceName: service.name,
          tickTs,
          checkIntervalSec,
          defenseRatePerSec,
          defenseWeight: service.weights.defense,
        },
      },
    ];
  }

  if (lastCheckOk === false) {
    if (!shouldApplyDowntimePenalty({ downtimePenaltyPerMin: input.downtimePenaltyPerMin }, 1)) {
      return [];
    }
    const penaltyPerTick = Math.floor((input.downtimePenaltyPerMin! * checkIntervalSec) / 60);
    return [
      {
        eventId,
        teamId,
        type: 'AD_DOWNTIME_PENALTY',
        source: 'native',
        pointsDelta: -penaltyPerTick,
        idempotencyKey: `ad_pen:${service.id}:${tickTs}`,
        subject: {
          mode: 'attack_defense',
          serviceId: service.id,
          serviceName: service.name,
          tickTs,
          checkIntervalSec,
          downtimePenaltyPerMin: input.downtimePenaltyPerMin,
        },
      },
    ];
  }

  // lastCheckOk === null — 아직 결정적 체크 없음
  return [];
}

/**
 * 다운타임 페널티 적용 여부 (FR-A5).
 *
 * 규칙: `downtimePenaltyPerMin`이 유한하고 0보다 큰 경우, 그리고 결정적
 * 실패가 최소 1회(`consecutiveFails >= 1`)이면 true. 호출자는
 * evaluateHealthCheck의 `consecutiveFail`을 전달한다 — 페널티는 첫 결정적
 * 다운 틱부터 적용된다 (유예 창 없음; 유예가 필요하면 호출자가
 * consecutiveFails 임계값을 조정).
 */
export function shouldApplyDowntimePenalty(
  config: { downtimePenaltyPerMin?: number },
  consecutiveFails: number,
): boolean {
  const penalty = config.downtimePenaltyPerMin;
  return (
    typeof penalty === 'number' &&
    Number.isFinite(penalty) &&
    penalty > 0 &&
    consecutiveFails >= 1
  );
}

/**
 * 레이트 조이너 공평성을 위한 서비스 수 정규화 인자 (FR-A13).
 *
 * 공식: `factor = 1 / max(1, teamServiceCount)`.
 * 호출자는 서비스별 틱 점수(예: computeDefenseTickEvents의 delta)에 이 인자를
 * 곱해, 서비스 수가 다른 팀(레이트 조이너 포함)도 동일 기준으로 비교 가능하게
 * 한다 — 즉 "서비스 수로 나눈 평균" 효과.
 *
 * 방어: 비유한 값(음/NaN 포함)은 1개 서비스로 간주하고 1을 반환한다.
 */
export function normalizeServiceCount(teamServiceCount: number): number {
  if (!Number.isFinite(teamServiceCount)) return 1;
  return 1 / Math.max(1, teamServiceCount);
}

// ─────────────────────────────────────────────
// 공격 점수 (FR-A3/A4)
// ─────────────────────────────────────────────

/** computeAttackPointEvents 입력 */
export interface AttackPointInput {
  eventId: string;
  teamId: string;
  attack: {
    submissionId: string;
    targetServiceId: string;
    targetTeamId: string;
  };
  /** 공격 가중치 (AttackDefenseEventConfig.attackWeight 또는 문제별 가중치) */
  weight: number;
  /** 공격 기본 점수 */
  basePoints: number;
}

/**
 * 공격 제출 1건에 대한 채점 이벤트 초안 (FR-A3/A4).
 *
 * 생성 규칙: AD_ATTACK_POINT 1건(필수).
 * - delta = floor(basePoints × weight)
 * - 키 `ad_atk:{submissionId}` — 공격 제출 단위 멱등 (같은 제출 재시도 → 같은 키,
 *   원장 UNIQUE 키가 중복 지급을 차단).
 * - subject에 (공격팀, 대상서비스, 대상팀) 귀속 정보 포함 (FR-A4) —
 *   팀Id는 공격팀, 대상은 subject.targetServiceId/targetTeamId로 기록.
 *
 * 방어: 비유한 weight/basePoints는 점수 0으로 처리한다 (예외 던지지 않음).
 * input.attack가 없으면(런타임 우회) 빈 배열 — 무조건 deref로 인한 크래시 방지 (L6).
 */
export function computeAttackPointEvents(input: AttackPointInput): ScoringEventDraft[] {
  if (!input.attack) return [];
  const raw = input.weight * input.basePoints;
  const delta = Number.isFinite(raw) ? Math.floor(raw) : 0;
  return [
    {
      eventId: input.eventId,
      teamId: input.teamId,
      type: 'AD_ATTACK_POINT',
      source: 'native',
      pointsDelta: delta,
      idempotencyKey: `ad_atk:${input.attack.submissionId}`,
      subject: {
        mode: 'attack_defense',
        submissionId: input.attack.submissionId,
        targetServiceId: input.attack.targetServiceId,
        targetTeamId: input.attack.targetTeamId,
        weight: input.weight,
        basePoints: input.basePoints,
      },
    },
  ];
}

// ─────────────────────────────────────────────
// 자사 서비스 플래그 정책 (FR-A11)
// ─────────────────────────────────────────────

/** 자사 서비스 플래그 제출 정책 (FR-A11: 거부 또는 부분 점수) */
export type OwnServiceFlagPolicy = 'reject' | 'half_points';

/** evaluateOwnServiceFlag 반환 */
export interface OwnServiceFlagResult {
  allowed: boolean;
  points: number;
}

/**
 * 자사 서비스 플래그 제출 평가 (FR-A11).
 *
 * - 'reject': 제출 거부 — {allowed: false, points: 0}.
 * - 'half_points': 허용하되 부분 점수 — {allowed: true, points: floor(basePoints/2)}.
 *
 * 방어: 비유한 basePoints는 0점 처리. 미지정 정책 문자열(런타임 우회)은
 * 보수적으로 'reject'와 동일하게 동작한다.
 */
export function evaluateOwnServiceFlag(
  policy: OwnServiceFlagPolicy,
  basePoints: number,
): OwnServiceFlagResult {
  switch (policy) {
    case 'reject':
      return { allowed: false, points: 0 };
    case 'half_points': {
      const points = Number.isFinite(basePoints) ? Math.floor(basePoints / 2) : 0;
      return { allowed: true, points };
    }
    default:
      return { allowed: false, points: 0 };
  }
}