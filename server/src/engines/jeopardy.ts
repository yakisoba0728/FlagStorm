/**
 * Jeopardy 네이티브 채점 엔진 (순수 함수 — DB/부수효과 없음, FR-J1..J9).
 *
 * 이 모듈은 도메인 입력을 받아 채점 이벤트 초안(ScoringEventDraft)을 계산한다.
 * 영속화는 호출자(API 계층)의 책임이며, 초안은 결정적 멱등성 키를 가진다
 * (같은 입력 → 같은 키, ADR-004).
 */
import { createHmac } from 'node:crypto';
import type { ChallengeConfig, FlagConfig } from '@flagstorm/shared';
import type { ScoringEventDraft } from '../ledger/types.js';
import type { JeopardySolveInput } from './types.js';

/** 플래그 정규화 옵션 (EventConfig.jeopardy.flagNormalization과 동일 형태) */
export interface FlagNormalization {
  trim: boolean;
  caseInsensitive: boolean;
}

/**
 * 플래그 원문을 이벤트 설정에 따라 정규화한다 (FR-J2).
 * - trim: 앞뒤 공백 제거
 * - caseInsensitive: 소문자화
 * 멱등: normalize(normalize(x)) === normalize(x).
 */
export function normalizeFlag(
  payload: string,
  norm: FlagNormalization,
): string {
  let value = payload;
  if (norm.trim) value = value.trim();
  if (norm.caseInsensitive) value = value.toLowerCase();
  return value;
}

/**
 * 정규화된 ReDoS 가드 휴리스틱 (문서화된 단순 규칙):
 *
 * 1. 패턴 길이 ≤ 200 (초과면 거부 — 복잡잡성 상한, FR-J2).
 * 2. 중첩 수량사 거부: 수량사(`*`, `+`, `?`, `{n,m}`)가 **자체 본문에 수량사를
 *    포함한 그룹**에 바로 적용된 경우 (예: `(a+)+`, `(a*)+b`, `(ab+)*`).
 *    스캐너는 괄호 스택으로 그룹 본문의 수량사 여부를 추적한다.
 *
 * 한계(의도적): 선택 기반 폭발 패턴(`(a|aa)+$`)이나 문자클래스 내부 수량사는
 * 이 단순 휴리스틱을 통과할 수 있다 — 길이 상한과 invalid-regex 거부(아래)가
 * 1차 방어선이고, 이 휴리스틱은 고전적 중첩 수량사 `(X+)+` 계열을 잡는다.
 * 보수적(과잉 거부)일 수 있으며, 운영자는 패턴을 단순화하면 된다.
 */
const MAX_REGEX_PATTERN_LENGTH = 200;

function hasNestedQuantifiers(pattern: string): boolean {
  /** 괄호 스택: 각 그룹의 본문에 수량사가 나타났는지 */
  const bodyHasQuantifier: boolean[] = [];
  /** 직전에 닫힌 그룹이 수량사 본문을 가졌는지 (수량사가 그룹에 적용될 때 확인) */
  let lastClosedGroupHadQuantifier = false;
  let inCharacterClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      i++; // 이스케이프된 문자는 원자(구조 문자 아님)
      continue;
    }
    if (inCharacterClass) {
      if (ch === ']') inCharacterClass = false;
      continue; // 클래스 내부의 *+?는 리터럴 — 중첩 판정에 기여하지 않음
    }
    if (ch === '[') {
      inCharacterClass = true;
      continue;
    }
    if (ch === '(') {
      bodyHasQuantifier.push(false);
      lastClosedGroupHadQuantifier = false;
      continue;
    }
    if (ch === ')') {
      lastClosedGroupHadQuantifier = bodyHasQuantifier.pop() ?? false;
      continue;
    }
    if (ch === '*' || ch === '+' || ch === '?') {
      if (lastClosedGroupHadQuantifier) return true; // (X수량사)수량사 → 중첩
      if (bodyHasQuantifier.length > 0) {
        bodyHasQuantifier[bodyHasQuantifier.length - 1] = true;
      }
      lastClosedGroupHadQuantifier = false;
      continue;
    }
    if (ch === '{') {
      // {n}, {n,}, {n,m}, {,m}, {,} 형태만 수량사로 인식 (그 외는 리터럴)
      const quant = /^\{\d*(,\d*)?\}/.exec(pattern.slice(i));
      if (quant) {
        if (lastClosedGroupHadQuantifier) return true;
        if (bodyHasQuantifier.length > 0) {
          bodyHasQuantifier[bodyHasQuantifier.length - 1] = true;
        }
        lastClosedGroupHadQuantifier = false;
        i += quant[0].length - 1;
      }
      continue;
    }
    // 일반 원자 문자
    lastClosedGroupHadQuantifier = false;
  }
  return false;
}

/**
 * 플래그 검증 (FR-J2 3종). 예외를 던지지 않고 boolean을 반환한다.
 *
 * @param config — 문제의 FlagConfig (static/regex/dynamic_hmac)
 * @param normalizedPayload — 이벤트 정규화 설정이 이미 적용된 제출 원문
 * @param teamSlug — dynamic_hmac용 팀 슬러그
 * @param challengeSlug — dynamic_hmac용 문제 슬러그
 * @param eventSecret — dynamic_hmac용 이벤트 시크릿
 * @param norm — static 비교에 적용할 정규화 옵션. 기본값은 관대한
 *   `{trim: true, caseInsensitive: true}` — 호출자는 이벤트 설정의
 *   flagNormalization을 전달해야 한다 (payload와 "같은 norm" 원칙).
 *
 * 타입별 동작:
 * - static: `normalizedPayload === normalizeFlag(config.value, norm)`.
 *   value 미설정(잘못된 설정)이면 false.
 * - regex: 길이 ≤ 200 + 중첩 수량사 가드 → `new RegExp(pattern).test(normalizedPayload)`.
 *   잘못된 정규식이면 false (throw 금지). 앵커링은 운영자 패턴 책임
 *   (예: `^flag\{.+\}$`) — test는 부분 일치 semantics.
 * - dynamic_hmac: 기대값 = `flag{` + HMAC-SHA256(eventSecret, `${teamSlug}:${challengeSlug}`)
 *   .hex.slice(0,32) + `}` — 정규화 후 대소문자 무시 비교.
 */
export function validateFlag(
  config: FlagConfig,
  normalizedPayload: string,
  teamSlug: string,
  challengeSlug: string,
  eventSecret: string,
  norm: FlagNormalization = { trim: true, caseInsensitive: true },
): boolean {
  switch (config.type) {
    case 'static': {
      if (typeof config.value !== 'string') return false;
      const expected = normalizeFlag(config.value, norm);
      return normalizedPayload === expected;
    }
    case 'regex': {
      const pattern = config.pattern;
      if (typeof pattern !== 'string') return false;
      // ReDoS 가드: 길이 상한 + 중첩 수량사 거부
      if (pattern.length > MAX_REGEX_PATTERN_LENGTH) return false;
      if (hasNestedQuantifiers(pattern)) return false;
      try {
        const regex = new RegExp(pattern);
        return regex.test(normalizedPayload);
      } catch {
        // 잘못된 정규식 — false 반환, 절대 throw하지 않는다
        return false;
      }
    }
    case 'dynamic_hmac': {
      const digest = createHmac('sha256', eventSecret)
        .update(`${teamSlug}:${challengeSlug}`)
        .digest('hex')
        .slice(0, 32);
      const expected = `flag{${digest}}`;
      // 정규화(정규화된 payload는 이미 소문일 수 있음) 후 대소문자 무시 비교
      const compared = normalizeFlag(normalizedPayload, {
        trim: true,
        caseInsensitive: true,
      });
      return compared === expected; // 기대값은 이미 소문자 hex
    }
  }
}

/**
 * 감쇠가 적용된 문제 배점을 계산한다 (FR-J5).
 *
 * @param challenge — {points: 기본 배점, config: 문제 설정(decay 참조)}
 * @param publishedAt — 문제 공개(감쇠 시작 기준) 시각. JeopardySolveInput에서는
 *   challenge.createdAt이 공개 시각으로 사용된다.
 * @param now — 채점 시점
 *
 * 동작:
 * - decay 미설정/none: 기본 배점.
 * - linear: 경과 시간당 `params.pointsPerHour` 감점.
 *   결과 = max(points − floor(pointsPerHour × 경과시간(시간)), 10% 하한).
 * - step: `params.intervalMin`마다 `params.stepPoints` 감점.
 *   결과 = max(points − floor(경과분/intervalMin) × stepPoints, 10% 하한).
 * - 하한: `ceil(points × 0.1)` (기본 배점의 10%, 정수 점수).
 * - 경과 시간이 음수(now < publishedAt)면 0으로 클램프.
 * - 결과 never negative: 최종 `max(0, …)` 클램프, 정수 반올림(floor).
 * - params 누락/비유한 값이면 감점 0 (방어적 기본값).
 */
export function computeDecayedPoints(
  challenge: { points: number; config: ChallengeConfig },
  publishedAt: Date,
  now: Date,
): number {
  const points = challenge.points;
  const decay = challenge.config.decay;
  const type = decay?.type ?? 'none';

  if (type === 'none') return points;

  const elapsedMs = Math.max(0, now.getTime() - publishedAt.getTime());

  let decayed = points;
  if (type === 'linear') {
    const rate = decay?.params?.pointsPerHour;
    if (typeof rate === 'number' && Number.isFinite(rate)) {
      const elapsedHours = elapsedMs / 3_600_000;
      const decayAmount = Math.floor(rate * elapsedHours);
      decayed = points - decayAmount;
    }
  } else if (type === 'step') {
    const stepPoints = decay?.params?.stepPoints;
    const intervalMin = decay?.params?.intervalMin;
    if (
      typeof stepPoints === 'number' &&
      Number.isFinite(stepPoints) &&
      typeof intervalMin === 'number' &&
      Number.isFinite(intervalMin) &&
      intervalMin > 0
    ) {
      const elapsedMin = elapsedMs / 60_000;
      const steps = Math.floor(elapsedMin / intervalMin);
      decayed = points - steps * stepPoints;
    }
  }

  const floorAtTenPercent = Math.ceil(points * 0.1);
  return Math.max(0, Math.floor(Math.max(decayed, floorAtTenPercent)));
}

/**
 * 힌트 구매 이벤트의 대상 문제 최소 형태.
 * 공유 `Challenge` 엔티티(공유 타입)가 이 형태를 구조적으로 만족한다.
 */
export interface HintableChallenge {
  id: string;
  eventId: string;
  slug: string;
  category: string;
  config: ChallengeConfig;
}

/**
 * 정답 제출 1건에 대한 채점 이벤트 초안 (FR-J4/J5/J8).
 *
 * 생성 규칙:
 * - FLAG_SOLVED (필수): delta = 감쇠 적용 배점(computeDecayedPoints),
 *   키 `flag:{teamId}:{challengeId}` — (팀,문제)당 성공 채점 1회 (FR-J8 멱등).
 * - FIRST_BLOOD (isFirstBloodOverall일 때): delta =
 *   `challenge.config.firstBloodBonus ?? event.config.jeopardy?.firstBloodBonus ?? 0`,
 *   키 `fb:{challengeId}` — 문제당 첫 피는 한 번만 (키 중복은 원장에서 dedup).
 *   보너스 미설정(0)이라도 원장 감사 목적으로 기록된다.
 * - SECOND_BLOOD (secondBloodBonus 설정 && isFirstBloodOverall이 아닐 때):
 *   delta = `event.config.jeopardy?.secondBloodBonus`, 키 `sb:{challengeId}`.
 *   입력 계약에 "2번째 풀이" 신호가 없으므로, 첫 피 이후의 모든 풀이에서
 *   동일 키로 방출하고 원장 UNIQUE 키가 정확히 1회만 기록하게 한다
 *   (즉 chronologically 두 번째 팀이 보너스를 획득).
 *
 * 모두 source 'native', subject = {challengeSlug, category, mode:'jeopardy'}.
 * 결정적: 같은 입력 → 같은 초안 (멱등 키 포함).
 */
export function computeSolveEvents(input: JeopardySolveInput): ScoringEventDraft[] {
  const { event, team, challenge, now } = input;
  const drafts: ScoringEventDraft[] = [];

  const subject = {
    challengeSlug: challenge.slug,
    category: challenge.category,
    mode: 'jeopardy' as const,
  };

  // FLAG_SOLVED — 감쇠 적용 배점
  const solvedPoints = computeDecayedPoints(
    { points: challenge.points, config: challenge.config },
    challenge.createdAt,
    now,
  );
  drafts.push({
    eventId: event.id,
    teamId: team.id,
    type: 'FLAG_SOLVED',
    source: 'native',
    pointsDelta: solvedPoints,
    idempotencyKey: `flag:${team.id}:${challenge.id}`,
    subject,
  });

  // FIRST_BLOOD — 문제의 첫 풀이
  if (input.isFirstBloodOverall) {
    const bonus =
      challenge.config.firstBloodBonus ??
      event.config.jeopardy?.firstBloodBonus ??
      0;
    drafts.push({
      eventId: event.id,
      teamId: team.id,
      type: 'FIRST_BLOOD',
      source: 'native',
      pointsDelta: bonus,
      idempotencyKey: `fb:${challenge.id}`,
      subject,
    });
  }

  // SECOND_BLOOD — 이벤트 수준 슬로블러드 보너스가 설정된 경우,
  // 첫 피 이후의 풀이에 대해 키 dedup으로 1회만 기록된다.
  const secondBloodBonus = event.config.jeopardy?.secondBloodBonus;
  if (secondBloodBonus !== undefined && !input.isFirstBloodOverall) {
    drafts.push({
      eventId: event.id,
      teamId: team.id,
      type: 'SECOND_BLOOD',
      source: 'native',
      pointsDelta: secondBloodBonus,
      idempotencyKey: `sb:${challenge.id}`,
      subject,
    });
  }

  return drafts;
}

/**
 * 힌트 구매 채점 이벤트 초안 (FR-J3).
 *
 * HINT_COST: delta = −hint.cost (음수), 키 `hint:{teamId}:{challengeId}:{hintId}`
 * — 힌트당 1회 구매 멱등. 존재하지 않는 hintId면 빈 배열 (예외 없음).
 * source 'native', subject는 풀이 이벤트와 같은 형태 + hintId.
 */
export function computeHintPurchaseEvents(
  challenge: HintableChallenge,
  hintId: string,
  teamId: string,
): ScoringEventDraft[] {
  const hint = challenge.config.hints.find((h) => h.id === hintId);
  if (!hint) return [];

  return [
    {
      eventId: challenge.eventId,
      teamId,
      type: 'HINT_COST',
      source: 'native',
      pointsDelta: -hint.cost,
      idempotencyKey: `hint:${teamId}:${challenge.id}:${hintId}`,
      subject: {
        challengeSlug: challenge.slug,
        category: challenge.category,
        mode: 'jeopardy',
        hintId,
      },
    },
  ];
}