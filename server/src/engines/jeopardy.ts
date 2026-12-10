/**
 * Jeopardy 네이티브 채점 엔진 (순수 함수 — DB/부수효과 없음, FR-J1..J9).
 *
 * 이 모듈은 도메인 입력을 받아 채점 이벤트 초안(ScoringEventDraft)을 계산한다.
 * 영속화는 호출자(API 계층)의 책임이며, 초안은 결정적 멱등성 키를 가진다
 * (같은 입력 → 같은 키, ADR-004).
 */
import { createHmac } from 'node:crypto';
import type { ChallengeConfig, FlagConfig, UnlockConfig } from '@flagstorm/shared';
import type { ScoringEventDraft } from '../ledger/types.js';
import type { JeopardySolveInput } from './types.js';

/** 플래그 정규화 옵션 (EventConfig.jeopardy.flagNormalization과 동일 형태) */
export interface FlagNormalization {
  trim: boolean;
  caseInsensitive: boolean;
}

/**
 * 플래그 원문을 이벤트 설정에 따라 정규화한다 (FR-J2/FR-J14).
 * - trim: 앞뒤 공백 제거
 * - caseInsensitive: 소문자화
 * - NFC 정규화는 항상 적용 (옵션 아님 — FR-J14): 동일해 보이는 Unicode도
 *   코드포인트 시퀀스가 다를 수 있다(예: 자모 분해 Hangul 한 vs 완성형
 *   한, 결합 문자 순서 차이). NFC를 **마지막 단계**에 적용해 출력이 항상
 *   NFC 안정적이 되도록 한다 —멱등: normalize(normalize(x)) === normalize(x)
 *   (NFC 후 재적용이 항등인 성질을 이용).
 */
export function normalizeFlag(
  payload: string,
  norm: FlagNormalization,
): string {
  let value = payload;
  if (norm.trim) value = value.trim();
  if (norm.caseInsensitive) value = value.toLowerCase();
  return value.normalize('NFC');
}

/**
 * 정규화된 ReDoS 가드 휴리스틱 (문서화된 보수적 규칙):
 *
 * 1. 패턴 길이 ≤ 200 (초과면 거부 — 복잡잡성 상한, FR-J2).
 * 2. 중첩 수량사 거부: 수량사(`*`, `+`, `?`, `{n,m}`)가 **자체 본문에 수량사를
 *    포함한 그룹**에 바로 적용된 경우 (예: `(a+)+`, `(a*)+b`, `(ab+)*`).
 *    하위 그룹을 통한 전파 포함: 수량사를 가진 하위 그룹이 닫히면 부모 그룹
 *    본문에도 수량사가 있다고 간주 — 예: `(a(b+)c)+`에서 내부 `(b+)`의 `+`가
 *    외부 그룹으로 전파되어 중첩 수량사로 거부됨. 선택지에 수량사가 있는
 *    경우(`(a|b+)+`)도 같은 규칙으로 잡힌다 (그룹 본문에 수량사 포함).
 * 3. 모호한 선택지 거부: 수량사가 적용된 그룹의 본문(중첩 그룹 재귀 포함)에
 *    상위 수준 선택지(`|`)가 2개 이상이고, 선택지 쌍마다 다음 중 하나면 거부:
 *    - 공통 접두어 > 0 (예: `(a|ab)+` — 같은 위치에서 두 선택지가 모두 매칭)
 *    - 공통 접미어 > 0 (예: `(abc|xbc)+`)
 *    - 빈 선택지(ε) 존재 (예: `(a|)+` — 무한 공허 반복 경로)
 *    상호교환 선택지(`(a|b)+`, `(cat|dog|bird)*`, `(ab|ba)+`)는 허용 —
 *    위치마다 결정적 매칭이라 지수 백트래킹 위험이 낮다.
 *
 * 스캐너는 괄호 스택으로 그룹 본문(문자열)과 수량사 여부를 함께 추적하고,
 * 수량사가 그룹에 적용되는 지점에서 위 규칙 2·3을 평가한다.
 *
 * 한계(의도적): 문자클래스 내부 수량사(`([a-z]+)+`)는 중첩으로 보지 않는다.
 * 이 휴리스틱은 보수적(과잉 거부)일 수 있으며, 운영자는 패턴을 단순화하면
 * 된다. 길이 상한과 invalid-regex 거부(절대 throw 금지)가 1차 방어선이다.
 */
/**
 * regex 플래그 패턴 길이 상한 (FR-J2 ReDoS 방지). attackEvidenceRegex 등
 * 다른 regex 검증 경로에서도 재사용 가능하도록 export한다 (security M-2).
 */
export const MAX_REGEX_PATTERN_LENGTH = 200;

/** 두 문자열이 공통 접두어를 갖는지 (길이 > 0) */
function sharesCommonPrefix(a: string, b: string): boolean {
  const len = Math.min(a.length, b.length);
  for (let k = 0; k < len; k++) {
    if (a[k] !== b[k]) return false;
  }
  return len > 0;
}

/** 두 문자열이 공통 접미어를 갖는지 (길이 > 0) */
function sharesCommonSuffix(a: string, b: string): boolean {
  const len = Math.min(a.length, b.length);
  for (let k = 1; k <= len; k++) {
    if (a[a.length - k] !== b[b.length - k]) return false;
  }
  return len > 0;
}

/**
 * 본문에서 상위 수준(괄호 깊이 0) `|`로 선택지를 분리한다.
 * 중첩 괄호/문자클래스/이스케이프를 무시한다.
 */
function splitTopLevelAlternations(body: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '\\') {
      current += body.slice(i, i + 2);
      i++;
      continue;
    }
    if (inClass) {
      current += ch;
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      current += ch;
      continue;
    }
    if (ch === '(') {
      depth++;
      current += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === '|' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/** 본문 내 최상위 그룹 `(...)`의 내부 본문들을 추출한다. */
function extractGroupBodies(body: string): string[] {
  const bodies: string[] = [];
  let depth = 0;
  let start = -1;
  let inClass = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') {
      if (depth === 0) start = i + 1;
      depth++;
      continue;
    }
    if (ch === ')' && depth > 0) {
      depth--;
      if (depth === 0) bodies.push(body.slice(start, i));
    }
  }
  return bodies;
}

/**
 * 양자화 그룹 본문이 모호한 선택지를 갖는지 판정 (가드 규칙 3).
 * 상위 수준 선택지의 공통 접두어/접미어/ε을 보고, 중첩 그룹 본체는 재귀 검사.
 */
function bodyHasAmbiguousAlternation(body: string): boolean {
  const alternatives = splitTopLevelAlternations(body);
  if (alternatives.length >= 2) {
    // 빈 선택지(ε)가 있으면 공허 반복 경로 → 모호
    if (alternatives.some((alt) => alt.length === 0)) return true;
    for (let i = 0; i < alternatives.length; i++) {
      for (let j = i + 1; j < alternatives.length; j++) {
        if (
          sharesCommonPrefix(alternatives[i]!, alternatives[j]!) ||
          sharesCommonSuffix(alternatives[i]!, alternatives[j]!)
        ) {
          return true;
        }
      }
    }
  }
  // 중첩 그룹 내부의 모호한 선택지 (양자화 그룹 안이면 위험)
  for (const inner of extractGroupBodies(body)) {
    if (bodyHasAmbiguousAlternation(inner)) return true;
  }
  return false;
}

/**
 * ReDoS 위험 패턴 판정 (가드 규칙 2·3): 중첩 수량사 또는 양자화 그룹의
 * 모호한 선택지가 있으면 true (→ validateFlag가 거부).
 *
 * export: API 계층(events.ts attackEvidenceRegex 설정 검증, services.ts
 * 공격 시점 fail-closed)이 동일 휴리스틱을 재사용한다 — 단일 진실 원천.
 */
export function hasReDoSRisk(pattern: string): boolean {
  /** 괄호 스택: 그룹 본문(문자열 누적) + 본문 내 수량사 여부 */
  const stack: Array<{ hasQuantifier: boolean; body: string[] }> = [];
  /** 직전 원자가 닫힌 그룹인지 (수량사가 그룹에 적용되는지 판정) */
  let lastClosedGroupHadQuantifier = false;
  let lastClosedGroupBody: string | undefined;
  let inCharacterClass = false;

  const appendBody = (s: string): void => {
    if (stack.length > 0) stack[stack.length - 1]!.body.push(s);
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;

    if (ch === '\\') {
      appendBody(pattern.slice(i, i + 2)); // 이스케이프 시퀀스는 원자
      lastClosedGroupHadQuantifier = false;
      lastClosedGroupBody = undefined;
      i++;
      continue;
    }

    if (inCharacterClass) {
      appendBody(ch);
      if (ch === ']') inCharacterClass = false;
      continue; // 클래스 내부의 *+?는 리터럴 — 중첩 판정에 기여하지 않음
    }

    if (ch === '[') {
      inCharacterClass = true;
      appendBody(ch);
      lastClosedGroupHadQuantifier = false; // 클래스는 새 원자
      lastClosedGroupBody = undefined;
      continue;
    }

    if (ch === '(') {
      stack.push({ hasQuantifier: false, body: [] });
      appendBody(ch);
      lastClosedGroupHadQuantifier = false;
      lastClosedGroupBody = undefined;
      continue;
    }

    if (ch === ')') {
      // 닫는 괄호를 현재 프레임 본문에 먼저 추가한 뒤(pop) 다음에 추출
      appendBody(ch);
      const frame = stack.pop();
      lastClosedGroupHadQuantifier = frame?.hasQuantifier ?? false;
      lastClosedGroupBody = frame ? frame.body.join('') : undefined;
      // 수량사를 포함한 하위 그룹이 닫히면 부모 프레임 본문에도 수량사가
      // 있다고 전파 — "본문에 수량사 포함" 판정을 재귀적으로 만든다.
      // 예: (a(b+)c)+ 에서 내부 (b+)의 '+'가 외부 그룹 A로 전파되어
      //     A에 적용된 '+'와 중첩 수량사로 잡힌다.
      if (frame?.hasQuantifier && stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }

    if (ch === '*' || ch === '+' || ch === '?') {
      appendBody(ch);
      if (lastClosedGroupHadQuantifier) return true; // 중첩 수량사 (X수량사)X
      if (lastClosedGroupBody !== undefined && bodyHasAmbiguousAlternation(lastClosedGroupBody)) {
        return true; // 모호한 선택지 양자화
      }
      if (stack.length > 0) stack[stack.length - 1]!.hasQuantifier = true;
      lastClosedGroupHadQuantifier = false;
      lastClosedGroupBody = undefined;
      continue;
    }

    if (ch === '{') {
      // {n}, {n,}, {n,m}, {,m}, {,} 형태만 수량사로 인식 (그 외는 리터럴)
      const quant = /^\{\d*(,\d*)?\}/.exec(pattern.slice(i));
      if (quant) {
        appendBody(quant[0]);
        if (lastClosedGroupHadQuantifier) return true;
        if (lastClosedGroupBody !== undefined && bodyHasAmbiguousAlternation(lastClosedGroupBody)) {
          return true;
        }
        if (stack.length > 0) stack[stack.length - 1]!.hasQuantifier = true;
        lastClosedGroupHadQuantifier = false;
        lastClosedGroupBody = undefined;
        i += quant[0].length - 1;
      } else {
        appendBody(ch); // 리터럴 중괄호
        lastClosedGroupHadQuantifier = false;
        lastClosedGroupBody = undefined;
      }
      continue;
    }

    // 일반 원자 문자
    appendBody(ch);
    lastClosedGroupHadQuantifier = false;
    lastClosedGroupBody = undefined;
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
 * - regex: 길이 ≤ 200 + ReDoS 가드(중첩 수량사/모호한 선택지) →
 *   `new RegExp(pattern).test(normalizedPayload)`. 잘못된 정규식이면 false
 *   (throw 금지). 앵커링은 운영자 패턴 책임 (예: `^flag\{.+\}$`) —
 *   test는 부분 일치 semantics.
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
      // ReDoS 가드: 길이 상한 + 중첩 수량사/모호한 선택지 거부
      if (pattern.length > MAX_REGEX_PATTERN_LENGTH) return false;
      if (hasReDoSRisk(pattern)) return false;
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
 * - challenge.points가 비유한 값(NaN/Infinity)이면 기본 배점 0 (방어적
 *   기본값 — 스펙 §7 NaN 엣지 케이스).
 */
export function computeDecayedPoints(
  challenge: { points: number; config: ChallengeConfig },
  publishedAt: Date,
  now: Date,
): number {
  const points = Number.isFinite(challenge.points) ? challenge.points : 0;
  const decay = challenge.config.decay;
  const type = decay?.type ?? 'none';

  if (type === 'none') return points;

  // Invalid Date(publishedAt/now) → NaN 차이는 0 경과로 취급 (방어적 기본값)
  const elapsedRaw = now.getTime() - publishedAt.getTime();
  const elapsedMs = Number.isFinite(elapsedRaw) ? Math.max(0, elapsedRaw) : 0;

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
  // Jeopardy 풀이는 문제가 전제 — 계약상 nullable이면 채점 이벤트 없음 (throw 금지)
  if (!challenge) return [];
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
 *
 * 방어: hint.cost가 비유한 값이면 0, 음수 비용은 0으로 클램프한다 ( 힌트
 * 비용은 차감 항목 — 음수 비용이 양수 보너스를 만드는 것은 설정 오류).
 */
export function computeHintPurchaseEvents(
  challenge: HintableChallenge,
  hintId: string,
  teamId: string,
): ScoringEventDraft[] {
  const hint = challenge.config.hints.find((h) => h.id === hintId);
  if (!hint) return [];

  const cost = Number.isFinite(hint.cost) ? Math.max(0, hint.cost) : 0;
  // -0을 +0으로 정규화 (Object.is 동등성 일관성)
  const delta = cost === 0 ? 0 : -cost;

  return [
    {
      eventId: challenge.eventId,
      teamId,
      type: 'HINT_COST',
      source: 'native',
      pointsDelta: delta,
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

// ─────────────────────────────────────────────
// 문제 공개 게이트 (FR-J6)
// ─────────────────────────────────────────────

/** 문제 공개 게이트 평가 컨텍스트 (FR-J6) */
export interface ChallengeGateContext {
  /** 게이트 평가 기준 시각 */
  now: Date;
  /**
   * 팀이 푼 문제 목록 — 카테고리/선행 풀이 조건 평가에 사용.
   * category는 문제의 카테고리 문자열 (Challenge.category와 동일 열거).
   */
  solved: Array<{ category: string }>;
}

/** evaluateChallengeGate 반환 — 공개 여부 + 판정 근거 (감사/시뮬레이터용) */
export interface ChallengeGateResult {
  open: boolean;
  reason: string;
}

/**
 * 문제 공개 게이트를 평가한다 (FR-J6). 예외를 던지지 않는다.
 *
 * 순수 함수 — 공개 게이트는 채점이 아니라 가시성 판정이며, DB/부수효과
 * 없이 결정적으로 평가한다. 소비자는 api 라우트(문제 목록/상세 강제)와
 * 규칙 시뮬레이터다 (엔진은 판정 로직만 제공하고 강제 자체는 호출자 책임).
 *
 * UnlockConfig.type별 시맨틱:
 * - 미설정 또는 'immediate': 항상 공개 ('immediate').
 * - 'time': params.at(ISO 문자열 또는 Date) 이상이면 공개. at 누락/invalid
 *   이거나 now가 Invalid면 공개 (fail-open — 설정 오류로 문제를 숨기는
 *   것보다 표시하는 것이 낫다, 문서화된 폴백).
 * - 'category': params.categoryId 카테고리의 풀이 수가
 *   params.requiresSolved 이상이면 공개. categoryId 누락이면 전체 카테고리
 *   카운트, requiresSolved 누락/비유한이면 1 (문서화된 폴백). 게이트의
 *   categoryId가 문제 자신의 카테고리와 별개임에 유의 — 설정된 categoryId
 *   기준으로만 평가한다.
 * - 'sequential': 푼 문제 수가 params.requiresSolved 이상이면 공개
 *   (누락/비유한이면 1 — "이전 문제 1개 풀이" 기본, FR-J6 "이전 문제
 *   풀이 조건").
 * - 알 수 없는 타입(런타임 우회): 미공개 (보수적 — evaluateCapture의
 *   unknown 처리 관행 준용).
 *
 * 결정적: 같은 입력 → 같은 결과 (게이트 평가는 채점 이벤트와 무관하므로
 * 멱등 키 없이 순수 판정만 반환한다).
 */
export function evaluateChallengeGate(
  unlock: UnlockConfig | undefined,
  ctx: ChallengeGateContext,
): ChallengeGateResult {
  const type = unlock?.type;
  const solved = Array.isArray(ctx?.solved) ? ctx.solved : [];

  switch (type) {
    case undefined:
    case 'immediate':
      return { open: true, reason: 'immediate' };

    case 'time': {
      const raw = unlock?.params?.at;
      const at =
        raw instanceof Date
          ? raw
          : typeof raw === 'string'
            ? new Date(raw)
            : undefined;
      if (!at || Number.isNaN(at.getTime())) {
        return { open: true, reason: 'time_gate_invalid_at_fail_open' };
      }
      const nowMs = ctx?.now?.getTime();
      if (nowMs === undefined || Number.isNaN(nowMs)) {
        return { open: true, reason: 'time_gate_invalid_now_fail_open' };
      }
      return nowMs >= at.getTime()
        ? { open: true, reason: 'time_reached' }
        : { open: false, reason: 'time_not_reached' };
    }

    case 'category': {
      const params = unlock?.params ?? {};
      const categoryId =
        typeof params.categoryId === 'string' ? params.categoryId : undefined;
      const requiresSolved =
        typeof params.requiresSolved === 'number' &&
        Number.isFinite(params.requiresSolved)
          ? params.requiresSolved
          : 1;
      const count = solved.filter(
        (s) => categoryId === undefined || s?.category === categoryId,
      ).length;
      const label = categoryId ?? '*';
      return count >= requiresSolved
        ? { open: true, reason: `category ${label}: ${count} >= ${requiresSolved}` }
        : { open: false, reason: `category ${label}: ${count} < ${requiresSolved}` };
    }

    case 'sequential': {
      const rawRequires = unlock?.params?.requiresSolved;
      const requiresSolved =
        typeof rawRequires === 'number' && Number.isFinite(rawRequires)
          ? rawRequires
          : 1;
      return solved.length >= requiresSolved
        ? { open: true, reason: `solved ${solved.length} >= ${requiresSolved}` }
        : { open: false, reason: `solved ${solved.length} < ${requiresSolved}` };
    }

    default:
      return { open: false, reason: 'unknown_gate_type' };
  }
}