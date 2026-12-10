/**
 * King of the Hill 네이티브 채점 엔진 (순수 함수 — DB/부수효과 없음, FR-K1..K10).
 *
 * 이 모듈은 도메인 입력을 받아 채점 이벤트 초안(ScoringEventDraft)을 계산한다.
 * 영속화는 호출자(API/워커 계층)의 책임이며, 초안은 결정적 멱등성 키를 가진다
 * (같은 입력 → 같은 키, ADR-004).
 *
 * KoTH 모델 (research/02 §3):
 * - 언덕 홀딩: 소유 팀에 초당 점수 누적 (FR-K2) — 60초 정렬 창으로 배칭하여
 *   이벤트 폭증을 방지한다.
 * - 캡처 토큰: TTL 기반 선점 토큰 (FR-K3/K7) — 토큰은 발급 팀에 바인딩된다.
 * - 언덕 로테이션: 시간 기반 활성 언덕 교체 (FR-K4).
 * - 킹 파일: 손상/빈 파일은 DOWN 처리 (FR-K9).
 */
import type { Hill, ServiceStatus } from '@flagstorm/shared';
import type { ScoringEventDraft } from '../ledger/types.js';
import { HEALTH_CHECK_DEFAULT_K } from './attackdefense.js';

// ─────────────────────────────────────────────
// 캡처 판정 (FR-K1)
// ─────────────────────────────────────────────

/** evaluateCapture 컨텍스트 — 언덕 캡처 조건 평가에 필요한 도메인 데이터 */
export interface CaptureContext {
  /** service_healthy 조건용: 대상 서비스의 현재 상태 */
  service?: {
    status: ServiceStatus;
    /** 마지막 체크 결과 — null이면 아직 체크 없음 */
    lastCheckOk: boolean | null;
  };
  /** flag_submit 조건용: 플래그 제출 검증 결과 */
  flagSubmission?: {
    correct: boolean;
    /** 이벤트 정규화가 적용된 제출 원문 */
    normalized: string;
    /** 기대값(정규화 후) — 제공 시 normalized와의 일치도 검증 */
    expected?: string;
  };
  /**
   * 선택: 최근 체크 이력(과거→현재 순서, 현재 미포함). 제공 시 K-of-N
   * (K = HEALTH_CHECK_DEFAULT_K, 기본 2) 연속 성공으로 결정적 up을 판정한다.
   * 미제공 시 단일 체크로 판정한다 (문서화된 폴백 — FR-K10의 체크 인터벌
   * 기본값 60초에서 단일 체크가 일반적).
   */
  history?: Array<{ ok: boolean }>;
}

/** evaluateCapture 반환 — captured + 판정 근거 (분쟁 감사용, FR-A10 관행 준용) */
export interface CaptureEvaluation {
  captured: boolean;
  reason: string;
}

/**
 * 언덕 캡처 조건을 평가한다 (FR-K1). 예외를 던지지 않는다.
 *
 * 조건별 시맨틱:
 * - `service_healthy`: 서비스가 "결정적으로 up"일 때 캡처.
 *   1) 서비스 컨텍스트 없음 → 미캡처.
 *   2) status가 alive 아님(running|starting 외: stopped/unhealthy/
 *      stopped_by_user) → 미캡처.
 *   3) lastCheckOk === null → 미캡처 ('service_check_unknown').
 *   4) lastCheckOk === false → 미캡처 ('service_check_failed').
 *   5) lastCheckOk === true:
 *      - context.history 제공 시: [...history, 현재] 끝에서의 연속 성공
 *        스텔러트가 K(기본 2) 이상 → 캡처, 미만 → 미캡처 (flaky).
 *      - history 미제공 시: 단일 체크 — 즉시 캡처 (문서화된 폴백).
 * - `flag_submit`: 제출이 정답일 때 캡처. expected가 제공되면
 *   normalized === expected 일치도 요구한다.
 * - 알 수 없는 조건 타입(런타임 우회): 미캡처 ('unknown_capture_condition').
 */
export function evaluateCapture(
  condition: Hill['captureCondition'],
  context: CaptureContext,
): CaptureEvaluation {
  switch (condition?.type) {
    case 'service_healthy': {
      const service = context?.service;
      if (!service) return { captured: false, reason: 'service_context_missing' };
      if (service.status !== 'running' && service.status !== 'starting') {
        return { captured: false, reason: `service_status:${service.status}` };
      }
      if (service.lastCheckOk === null) {
        return { captured: false, reason: 'service_check_unknown' };
      }
      if (service.lastCheckOk === false) {
        return { captured: false, reason: 'service_check_failed' };
      }
      // 현재 체크가 성공 — 이력 유무에 따라 결정성 판정
      const history = Array.isArray(context.history) ? context.history : null;
      if (history === null) {
        // 단일 체크 폴백 (history 미제공)
        return { captured: true, reason: 'service_healthy_single_check' };
      }
      const outcomes = [...history.map((h) => h.ok), true];
      let streak = 0;
      for (let i = outcomes.length - 1; i >= 0 && outcomes[i]; i--) streak++;
      return streak >= HEALTH_CHECK_DEFAULT_K
        ? { captured: true, reason: 'service_decisive_up' }
        : { captured: false, reason: 'service_not_decisive_up' };
    }
    case 'flag_submit': {
      const sub = context?.flagSubmission;
      if (!sub) return { captured: false, reason: 'flag_submission_missing' };
      if (sub.expected !== undefined && sub.normalized !== sub.expected) {
        return { captured: false, reason: 'flag_normalized_mismatch' };
      }
      return sub.correct
        ? { captured: true, reason: 'flag_submitted_correct' }
        : { captured: false, reason: 'flag_incorrect' };
    }
    default:
      return { captured: false, reason: 'unknown_capture_condition' };
  }
}

// ─────────────────────────────────────────────
// 홀딩 점수 (FR-K2)
// ─────────────────────────────────────────────

/** computeHoldPointsEvents 입력 — 언덕 홀딩 점수 크레딧 계산 */
export interface HoldPointsInput {
  eventId: string;
  hillId: string;
  teamId: string;
  /** 언덕별 초당 홀딩 점수 (Hill.holdRatePerSec — 정수 기대) */
  holdRatePerSec: number;
  /** 홀딩 시작 시각 (hill_states.held_since) */
  heldSince: Date;
  /** 채점 시점 */
  now: Date;
  /**
   * 마지막 크레딧 시각. null이면 heldSince부터 계산.
   * 호출자는 크레딧 후 `시작 + 지급 정수초`를 lastCreditedAt으로 저장해야
   * 서브초 잔여분이 유실되지 않는다 (노 드리프트 보장, 아래 참조).
   */
  lastCreditedAt: Date | null;
}

/**
 * 홀딩 점수 이벤트를 계산한다 (FR-K2).
 *
 * 모델: [시작, 크레딧 종료] 구간을 60초 정렬 창(에폭 기준)으로 분할하고,
 * 창당 KOTH_HOLD 1건을 방출한다 — 이벤트 폭증 방지(배칭). 각 창의 점수는
 * `holdRatePerSec × 창 내 정수초`이다.
 *
 * 창 경계 정렬 (M1/scoring-b): 크레딧 종료를 `floor(now/60s)×60s`로 정렬한다.
 * 각 창의 delta가 (창, 시작 시각)에만 의존하고 실행 시점 `now`에 의존하지
 * 않게 되어, 틱 드리프트(setInterval 밀림/재시작 지연) 시 진행 중 창이 첫
 * 방출 초스의 부분 초 값으로 동결되는 문제를 구조적으로 제거한다. 같은 창
 * 안의 임의 now → 동일 출력 (드리프트 안전·멱등). 대가: 진행 중 창(아직
 * 완료되지 않은 창)은 창 완료 시점까지 ≤59초 크레딧 지연 — 60초 틱 워커에서는
 * 다음 틱에 정산되므로 영구 유실은 없다.
 *
 * 항등식: `Σ delta === holdRatePerSec × 정수초(endAligned − effStart)`,
 * endAligned = floor(now/60s)×60s (속성 테스트 P2의 "총 정수초"는 정렬
 * 기준 경과초로 해석). 호출자는 크레딧 후 lastCreditedAt을 `이전 시작 +
 * 지급 정수초`로 갱신하면 서브초 잔여분이 보존되고 배치가 작아진다
 * (증분 패턴 — 선택, 미사용 시 전체 재계산 패턴으로 동작).
 *
 * 결정성/멱등성: 키는
 * `koth_hold:{hillId}:{teamId}:{windowStartTick}:{batchStartTick}`
 * (windowStartTick = 에폭 초 기준 창 시작, 60의 배수; batchStartTick =
 * 크레딧 배치 시작 시각의 에폭 초). 같은 입력 → 같은 키·같은 delta이므로
 * 재시도/리플레이 안전하고, 원장 UNIQUE 키가 중복 크레딧을 차단한다.
 *
 * 키에 batchStartTick 세그먼트를 포함하는 이유: 인접 크레딧 배치가 같은
 * 60초 창을 공유할 수 있다(크레딧 시점이 창 경계에 정렬되지 않으면 — 예:
 * 이벤트 시작이 분 경계가 아닐 때 60초.INTERVAL 워커). 창 키만 쓰면 인접
 * 배치의 크레딧이 동일 키로 dedup되어 점수가 유실되므로, 배치 시작 시각으로
 * 배치 간 유실을 막는다. 재시도(같은 시작 시각)는 동일 키 → dedup 유지.
 *
 * 방어: 시작 ≥ 정렬 종료, Invalid Date, 비유한 요율은 빈 배열/0 요율로
 * 처리 (예외 던지지 않음).
 */
export function computeHoldPointsEvents(input: HoldPointsInput): ScoringEventDraft[] {
  const { eventId, hillId, teamId, heldSince, now } = input;
  const start = (input.lastCreditedAt ?? heldSince).getTime();
  const end = now.getTime();

  if (Number.isNaN(start) || Number.isNaN(end)) return [];

  const rate = Number.isFinite(input.holdRatePerSec) ? input.holdRatePerSec : 0;
  const WINDOW_SEC = 60;
  // M1: 크레딧 종료를 60초 창 경계로 정렬 — 창 delta의 실행 시점 독립성
  // (틱 드리프트에도 진행 중 창이 동결되지 않는다).
  const endAligned = Math.floor(end / (WINDOW_SEC * 1000)) * (WINDOW_SEC * 1000);

  if (endAligned <= start) return [];

  const totalWholeSeconds = Math.floor((endAligned - start) / 1000);
  if (totalWholeSeconds <= 0) return [];

  const batchStartTick = Math.floor(start / 1000);
  const drafts: ScoringEventDraft[] = [];
  // 첫 창은 시작 시각이 포함된 정렬 창 (키의 windowStartTick)
  let tick = Math.floor(start / 1000 / WINDOW_SEC) * WINDOW_SEC;
  let allocated = 0;

  while (tick * 1000 < endAligned) {
    const segStart = Math.max(start, tick * 1000);
    const segEnd = Math.min(endAligned, (tick + WINDOW_SEC) * 1000);
    let seconds = Math.floor((segEnd - segStart) / 1000);
    if (segEnd >= endAligned) {
      // 마지막 창: 서브초 나머지를 흡수하여 총합을 정확히 맞춤 (노 드리프트)
      seconds = totalWholeSeconds - allocated;
    }
    if (seconds > 0) {
      drafts.push({
        eventId,
        teamId,
        type: 'KOTH_HOLD',
        source: 'native',
        // 정수 delta 계약 — 소수 요율이라도 내림 정수화 (엔진 공통 관례)
        pointsDelta: Math.floor(rate * seconds),
        idempotencyKey: `koth_hold:${hillId}:${teamId}:${tick}:${batchStartTick}`,
        subject: {
          mode: 'koth',
          hillId,
          teamId,
          windowStartTick: tick,
          creditStartTick: batchStartTick,
          seconds,
          holdRatePerSec: rate,
        },
      });
    }
    allocated += seconds;
    tick += WINDOW_SEC;
  }

  return drafts;
}

// ─────────────────────────────────────────────
// 캡처 토큰 (FR-K3/K7)
// ─────────────────────────────────────────────

/** computeCaptureTokenEvents 입력 — 토큰은 KothEventConfig.captureToken에서 발급 */
export interface CaptureTokenInput {
  eventId: string;
  hillId: string;
  teamId: string;
  token: {
    id: string;
    issuedAt: Date;
    expiresAt: Date;
    /** 발급 시점 스냅샷 보너스 — 리플레이 안정성 위해 토큰 값 사용 */
    bonus: number;
  };
  /** 토큰 평가 시점 */
  now: Date;
  /** 이벤트 설정 KothEventConfig.captureToken */
  config: { enabled: boolean; ttlSec: number; bonus: number };
}

/**
 * 캡처 토큰 보너스 이벤트를 계산한다 (FR-K3).
 *
 * 규칙: 토큰이 **만료 시각 이후**이고 (호출자가 확인한) 동일 팀 소유권 유지
 * 조건을 만족하면 KOTH_CAPTURE_BONUS 1건. 키 `koth_tok:{tokenId}` — 토큰당
 * 1회 멱등.
 *
 * 전제 (호출자 책임):
 * - 토큰이 해당 팀의 언덕 소유권과 바인딩되어 있다는 것
 *   (validateTokenOwnership + hill_states.ownerTeamId로 검증).
 * - 이 순수 함수는 소유권/타이밍 게이트(enabled, 만료)만 평가한다.
 *
 * 반환:
 * - config.enabled === false → [].
 * - now < token.expiresAt → [] (아직 만료 전 — 보너스 아직 부여 시점 아님).
 * - 그 외 → KOTH_CAPTURE_BONUS 1건, delta = floor(bonus),
 *   bonus는 토큰 스냅샷(token.bonus) 우선, 비유한 값이면 config.bonus 폴백.
 *
 * 방어: Invalid Date → 빈 배열 (예외 던지지 않음).
 */
export function computeCaptureTokenEvents(input: CaptureTokenInput): ScoringEventDraft[] {
  const { eventId, hillId, teamId, token, now, config } = input;
  if (!config.enabled) return [];
  if (Number.isNaN(now.getTime()) || Number.isNaN(token.expiresAt.getTime())) return [];
  if (now.getTime() < token.expiresAt.getTime()) return [];

  // 보너스 폴백 체인: 토큰 스냅샷 → 이벤트 설정 → 0 (비유한 값 방어)
  const bonus = Number.isFinite(token.bonus)
    ? token.bonus
    : Number.isFinite(config.bonus)
      ? config.bonus
      : 0;
  return [
    {
      eventId,
      teamId,
      type: 'KOTH_CAPTURE_BONUS',
      source: 'native',
      pointsDelta: Math.floor(bonus),
      idempotencyKey: `koth_tok:${token.id}`,
      subject: {
        mode: 'koth',
        hillId,
        teamId,
        tokenId: token.id,
        issuedAt: token.issuedAt.toISOString(),
        expiresAt: token.expiresAt.toISOString(),
        bonus,
      },
    },
  ];
}

/**
 * 캡처 토큰 소유권 검증 (FR-K7).
 *
 * 토큰은 발급 팀에 바인딩된다 — 다른 팀이 토큰을 재사용(capture)하는 것을
 * 거부하기 위한 순수 검증. teamId 일치 시 true.
 */
export function validateTokenOwnership(token: { teamId: string }, teamId: string): boolean {
  return token.teamId === teamId;
}

// ─────────────────────────────────────────────
// 자동 해제 (FR-K8)
// ─────────────────────────────────────────────

/** evaluateAutoRelease 입력 — AFK/팀 소멸 홀더의 자동 해제 평가 */
export interface AutoReleaseInput {
  /** 현재 홀더 팀 — null이면 언덕이 비어 있음 */
  ownerTeamId: string | null;
  /** 홀딩 시작 시각 — null이면 시작 시각 불명 */
  heldSince: Date | null;
  /** 평가 시점 */
  now: Date;
  /** 유예 기간(분) — 이 기간 후 자동 해제 */
  graceMin: number;
}

/** evaluateAutoRelease 반환 */
export interface AutoReleaseEvaluation {
  /** 자동 해제 수행 여부 */
  release: boolean;
  /**
   * 현재까지 누적된 홀딩 정수초 (floor). 해제 시 이만큼의 홀딩 시간을
   * 크레딧한다 (FR-K8: "유예 기간 후 자동 해제, 홀딩 크레딧").
   * 홀더 없음/시작 시각 불명/경계 오류 시 0.
   */
  creditSeconds: number;
}

/**
 * 홀더 AFK/팀 소멸 시 자동 해제를 평가한다 (FR-K8).
 *
 * 규칙:
 * - 홀더 없음(ownerTeamId null) → 해제 불필요 {release: false, creditSeconds: 0}.
 * - 홀더 있음:
 *   - 경과 = max(0, now − heldSince) (서브초는 버림, now < heldSince 클램프).
 *   - release = 경과 ≥ graceMin×60초 (경계 포함 — 정확히 grace면 해제).
 *   - creditSeconds = 경과 정수초.
 * - heldSince null(시작 불명) → 보수적으로 해제하지 않음 {release: false,
 *   creditSeconds: 0}.
 *
 * 방어: 비유한 graceMin은 0(즉시 해제)으로, Invalid Date는 0 경과로 처리
 * (예외 던지지 않음).
 */
export function evaluateAutoRelease(input: AutoReleaseInput): AutoReleaseEvaluation {
  const { ownerTeamId, heldSince, now, graceMin } = input;
  if (ownerTeamId === null) {
    return { release: false, creditSeconds: 0 };
  }
  if (heldSince === null || Number.isNaN(heldSince.getTime()) || Number.isNaN(now.getTime())) {
    return { release: false, creditSeconds: 0 };
  }
  const grace = Number.isFinite(graceMin) && graceMin > 0 ? graceMin : 0;
  const elapsedMs = Math.max(0, now.getTime() - heldSince.getTime());
  const creditSeconds = Math.floor(elapsedMs / 1000);
  const release = elapsedMs >= grace * 60_000;
  return { release, creditSeconds };
}

// ─────────────────────────────────────────────
// 킹 파일 (FR-K9)
// ─────────────────────────────────────────────

/** 킹 파일 상태 — valid: 팀명 기재됨, corrupted: 판독 불가, empty: 팀명 미기재 */
export type KingFileState = 'valid' | 'corrupted' | 'empty';

/** evaluateKingFileState 반환 */
export interface KingFileEvaluation {
  state: KingFileState;
  /** valid일 때 팀명 (trim 적용), 그 외 null */
  teamName: string | null;
}

/**
 * 킹 파일 내용을 평가한다 (FR-K9, CTF7 페어플레이 규칙).
 *
 * 규칙:
 * - null (파일 없음/판독 불가) → 'corrupted' — DOWN 처리, 해당 INTERVAL
 *   점수 없음, 관리자 알림.
 * - 빈 문자열/공백만 → 'empty' — 팀명 미기재, 동일하게 점수 없음 + 알림.
 * - 그 외 → 'valid', 팀명 = trim(내용) (전체 내용을 팀명으로 간주 —
 *   후처리(첫 줄 추출 등)는 호출자 책임).
 *
 * 예외를 던지지 않는다.
 */
export function evaluateKingFileState(fileContent: string | null): KingFileEvaluation {
  if (fileContent === null) {
    return { state: 'corrupted', teamName: null };
  }
  const trimmed = fileContent.trim();
  if (trimmed.length === 0) {
    return { state: 'empty', teamName: null };
  }
  return { state: 'valid', teamName: trimmed };
}

/** computeCorruptedIntervalEvents 입력 — 손상 인터벌 1개의 평가 요청 */
export interface CorruptedKingIntervalInput {
  eventId: string;
  hillId: string;
  hillName: string;
  /** 점수 구간 시작 (체크 창) */
  intervalStart: Date;
  /** 점수 구간 끝 (다음 창 시작) */
  intervalEnd: Date;
  /** evaluateKingFileState 결과 */
  evaluation: KingFileEvaluation;
}

/** computeCorruptedIntervalEvents 반환 */
export interface CorruptedKingResult {
  /**
   * 채점 이벤트 — 항상 빈 배열 (FR-K9: 손상 인터벌에는 점수 없음).
   * 홀딩 점수는 정상 인터벌에서 computeHoldPointsEvents가 담당한다.
   */
  events: ScoringEventDraft[];
  /**
   * 시스템 알림 제안 (메타데이터) — 호출자가 알림 채널(feed/announcement/
   * 웹훅) 여부를 결정한다. valid 상태면 null.
   */
  notification: {
    channel: 'announcement';
    message: string;
    metadata: Record<string, unknown>;
  } | null;
}

/**
 * 킹 파일이 손상/빈 상태인 인터벌의 채점 결과를 계산한다 (FR-K9).
 *
 * 반환: 채점 이벤트는 항상 [] (해당 INTERVAL 점수 없음) + 상태별 알림 제안.
 * - 'corrupted'/'empty' → 관리자용 announcement 알림 제안 (파일 복구 권고).
 * - 'valid' → 알림 없음 (정상 — 점수는 computeHoldPointsEvents 담당).
 *
 * 예외를 던지지 않는다.
 */
export function computeCorruptedIntervalEvents(
  input: CorruptedKingIntervalInput,
): CorruptedKingResult {
  const { hillName, intervalStart, intervalEnd, evaluation } = input;
  if (evaluation.state === 'valid') {
    return { events: [], notification: null };
  }
  // Invalid Date는 toISOString()에서 throw한다 — 'invalid' 문자열로 대체하여
  // "예외를 던지지 않는다" 계약을 지킨다 (방어적 처리).
  const iso = (d: Date): string =>
    d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : 'invalid';
  const startIso = iso(intervalStart);
  const endIso = iso(intervalEnd);
  const message =
    evaluation.state === 'corrupted'
      ? `King file corrupted for hill "${hillName}" — no scoring this interval ` +
        `(${startIso} → ${endIso}). ` +
        `Restore the king file with a valid team name.`
      : `King file for hill "${hillName}" has no team name — no scoring this interval ` +
        `(${startIso} → ${endIso}). ` +
        `A team must write its name into the king file.`;
  return {
    events: [],
    notification: {
      channel: 'announcement',
      message,
      metadata: {
        hillId: input.hillId,
        eventId: input.eventId,
        state: evaluation.state,
        teamName: evaluation.teamName,
        intervalStart: startIso,
        intervalEnd: endIso,
      },
    },
  };
}

// ─────────────────────────────────────────────
// 언덕 로테이션 (FR-K4)
// ─────────────────────────────────────────────

/** computeRotationEvents 입력 — 시간 기반 언덕 로테이션 설정 */
export interface RotationInput {
  /** 로테이션 순서 = 배열 순서 (호출자가 운영자 설정 순서로 전달) */
  hills: Array<{ id: string; name: string }>;
  /** 이벤트 설정 KothEventConfig.rotation */
  rotation: { enabled: boolean; intervalMin: number };
  /** 이벤트 시작 시각 — 로테이션 윈도우의 기준점 */
  eventStart: Date;
  /** 현재 시각 */
  now: Date;
}

/** computeRotationEvents 반환 — 현재 로테이션 창의 활성 언덕 */
export interface RotationEvaluation {
  /** 현재 창의 활성 언덕 ID 목록 */
  activeHillIds: string[];
  /** 이벤트 시작 후 최소 1개 로테이션 경계를 지났는지 (윈도우 인덱스 ≥ 1) */
  rotated: boolean;
  /** 판정 근거 (감사/디버그용 상수 문자열) */
  reason: string;
}

/**
 * 시간 기반 언덕 로테이션을 평가한다 (FR-K4).
 *
 * 모델: 이벤트 시작을 기준점으로 `intervalMin`분 윈도우로 시간을 분할한다.
 * 로테이션 활성화 시 각 윈도우 i에서는 언덕 목록의 i번째 언덕
 * (`hills[i mod n]`) **정확히 1개**가 활성이다 — 결정적/테스트 가능하며,
 * "모든 언덕을 항상 활성"을 원하면 로테이션을 비활성화하면 된다.
 *
 * 반환:
 * - 로테이션 비활성 → 모든 언덕 활성, rotated false, 'rotation_disabled'.
 * - 활성화 + 유효 설정 → 현재 창의 언덕 1개.
 *   rotated = 윈도우 인덱스 ≥ 1 (최소 1회 경계 통과).
 *   reason: 'rotation_initial_window' (윈도우 0) / 'rotation_active' (이후).
 * - 방어: 언덕 목록 비어있음 → 빈 배열 'no_hills'; intervalMin 비유한/0 이하
 *   → 전체 언덕 활성 'invalid_rotation_config'; now < eventStart → 윈도우 0
 *   (클램프). 예외를 던지지 않는다.
 */
export function computeRotationEvents(input: RotationInput): RotationEvaluation {
  const { hills, rotation, eventStart, now } = input;

  if (hills.length === 0) {
    return { activeHillIds: [], rotated: false, reason: 'no_hills' };
  }
  if (!rotation.enabled) {
    return {
      activeHillIds: hills.map((h) => h.id),
      rotated: false,
      reason: 'rotation_disabled',
    };
  }
  if (!Number.isFinite(rotation.intervalMin) || rotation.intervalMin <= 0) {
    return {
      activeHillIds: hills.map((h) => h.id),
      rotated: false,
      reason: 'invalid_rotation_config',
    };
  }

  const elapsedMs = Math.max(0, now.getTime() - eventStart.getTime());
  const windowMs = rotation.intervalMin * 60_000;
  const windowIndex = Math.floor(elapsedMs / windowMs);
  const activeHill = hills[windowIndex % hills.length]!;

  return {
    activeHillIds: [activeHill.id],
    rotated: windowIndex >= 1,
    reason: windowIndex >= 1 ? 'rotation_active' : 'rotation_initial_window',
  };
}