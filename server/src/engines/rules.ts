/**
 * 선언적 채점 규칙 오버레이 엔진 (FR-CU1..CU3, ADR-004 하이브리드).
 *
 * 규칙은 이벤트 JSONB(config.scoringRules)에 저장된 선언적 DSL이며,
 * 네이티브 엔진 이벤트 위에 "오버레이"로 추가 점수를 만든다. 모든 의미 있는
 * 효과는 RULE_EFFECT 채점 이벤트로 원장에 기록되어 리플레이/감사 대상이 된다.
 *
 * 결정성: 같은 (rules, trigger) 입력 → 같은 이벤트/키 (멱등 키는
 * 규칙 id + subject 식별자에서 결정적으로 파생).
 */
import type {
  RuleCondition,
  RuleEffect,
  ScoringRule,
} from '@flagstorm/shared';
import type { ScoringEventDraft } from '../ledger/types.js';
import type {
  RuleEvaluationResult,
  RuleTriggerContext,
} from './types.js';

/** 조건 평가에서 쓰는 subject 필드의 안전 추출 헬퍼 */
function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asDate(value: unknown): Date | undefined {
  if (value instanceof Date) return value;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
}

/**
 * 시간 창 조건 (field: timeWindow, op: within).
 *
 * 이벤트 시작(context.startsAt) 기준 [startMin, startMin+범위] 분 창 안에
 * 트리거 발생 시각이 들어가는지 판정한다. 발생 시각은 트리거 컨텍스트에서
 * context.now → subject.firedAt → subject.timestamp 순으로 찾는다.
 * endMin 미설정이면 상한 없음(하한만 검사). 시작/발생 시각 없으면 조건 실패.
 */
function evalTimeWindow(
  value: { startMin: number; endMin?: number },
  subject: Record<string, unknown>,
  context: Record<string, unknown> | undefined,
): boolean {
  const startsAt = asDate(context?.startsAt);
  if (!startsAt) return false;

  const firedAt =
    asDate(context?.now) ??
    asDate(subject.firedAt) ??
    asDate(subject.timestamp);
  if (!firedAt) return false;

  const elapsedMin = (firedAt.getTime() - startsAt.getTime()) / 60_000;
  const lower = value.startMin;
  const upper = value.endMin ?? Number.POSITIVE_INFINITY;
  return elapsedMin >= lower && elapsedMin <= upper;
}

/**
 * 태그 조건 (field: tag, op: eq). subject.tag(문자열) 또는
 * subject.tags(문자열 배열) 중 하나와 일치하면 통과.
 */
function evalTag(value: string, subject: Record<string, unknown>): boolean {
  if (asString(subject.tag) === value) return true;
  const tags = subject.tags;
  if (Array.isArray(tags)) {
    return tags.some((t) => t === value);
  }
  return false;
}

/**
 * 팀 조건 (field: team, op: eq — 팀 슬러그 비교).
 * subject.teamSlug(문자열), subject.team(문자열 슬러그),
 * subject.team.slug(객체) 중 하나로 판정.
 */
function evalTeam(value: string, subject: Record<string, unknown>): boolean {
  if (asString(subject.teamSlug) === value) return true;
  if (asString(subject.team) === value) return true;
  const team = subject.team;
  if (team !== null && typeof team === 'object' && 'slug' in team) {
    return asString((team as { slug: unknown }).slug) === value;
  }
  return false;
}

/**
 * 단일 조건 평가. 필드 누락/타입 불일치 → 조건 실패 (AND 시맨틱에서
 * 탈락 — 데이터 없는 조건은 통과시키지 않는다).
 */
function evalCondition(
  condition: RuleCondition,
  subject: Record<string, unknown>,
  context: Record<string, unknown> | undefined,
): boolean {
  switch (condition.field) {
    case 'category': {
      const category = asString(subject.category);
      if (category === undefined) return false;
      if (condition.op === 'eq') return category === condition.value;
      // op === 'in'
      return Array.isArray(condition.value) && condition.value.includes(category);
    }
    case 'points': {
      const points = asNumber(subject.points);
      if (points === undefined) return false;
      switch (condition.op) {
        case 'gte':
          return points >= condition.value;
        case 'lte':
          return points <= condition.value;
        case 'eq':
          return points === condition.value;
      }
      return false;
    }
    case 'tag':
      return condition.op === 'eq' && evalTag(condition.value, subject);
    case 'team':
      return condition.op === 'eq' && evalTeam(condition.value, subject);
    case 'timeWindow':
      return (
        condition.op === 'within' &&
        evalTimeWindow(condition.value, subject, context)
      );
    case 'count': {
      // 동일 트리거 누적 횟수 — subject.count에 호출자가 제공 (없으면 실패)
      const count = asNumber(subject.count);
      if (count === undefined) return false;
      return condition.op === 'gte' && count >= condition.value;
    }
  }
}

/** 규칙이 트리거와 일치하는지 (트리거 종류 + 활성 상태) */
function ruleMatches(
  rule: ScoringRule,
  trigger: RuleTriggerContext['trigger'],
): boolean {
  return rule.enabled && rule.trigger === trigger;
}

/**
 * 규칙 효과 → 채점 이벤트 초안.
 *
 * 멱등 키: `rule:{ruleId}:{subject.eventId}:{subject.uniqueRef}` —
 * 규칙 id와 트리거 인스턴스 식별자에서 결정적으로 파생된다. 같은 트리거를
 * 두 번 평가해도 같은 키 (원장 dedup). 주의: 한 규칙에 채점 효과가 2개 이상이면
 * 동일 키가 공유되어 원장에 첫 효과만 기록된다 (DO NOTHING) — 복수 효과 규칙은
 * effect별로 다른 uniqueRef를 쓰는 호출자 규약 또는 규칙 분리를 권장.
 *
 * 효과별 시맨틱스:
 * - add_points: delta = effect.points (음수 허용 → penalty 버킷).
 * - multiply: delta = floor(base × (factor − 1)).
 *   applyTo 'submission': base = subject.points (숫자 아니면 0).
 *   applyTo 'team_total': base = subject.teamTotal (숫자 아니면 0).
 *   factor < 1이면 음수 delta (감쇠 효과).
 * - set_bonus: delta = effect.points, 이벤트 subject.bonus = effect.bonus.
 * - decay_apply: 채점 이벤트 없음 — 감쇠는 네이티브 엔진이 풀이 시점에
 *   적용(computeDecayedPoints)하며, 규칙의 decay_apply는 선언적 설정이다.
 * - notify: 채점 이벤트 없음, notifications로만 전달.
 *
 * draft의 eventId/teamId는 subject.eventId(문자열)/subject.teamId(문자열|null)
 * 에서 온다 — 호출자(트리거 발생 계층)가 채워야 하는 계약 필드.
 */
function effectToDraft(
  rule: ScoringRule,
  effect: RuleEffect,
  subject: Record<string, unknown>,
  triggerName: RuleTriggerContext['trigger'],
): ScoringEventDraft | null {
  const eventId = asString(subject.eventId) ?? '';
  const teamId = asString(subject.teamId) ?? null;
  const idempotencyKey = `rule:${rule.id}:${eventId}:${asString(subject.uniqueRef) ?? ''}`;

  const baseSubject: Record<string, unknown> = {
    ruleId: rule.id,
    ruleVersion: rule.version,
    trigger: triggerName,
  };

  switch (effect.type) {
    case 'add_points':
      return {
        eventId,
        teamId,
        type: 'RULE_EFFECT',
        source: 'rule',
        pointsDelta: effect.points,
        idempotencyKey,
        subject: baseSubject,
      };
    case 'multiply': {
      const base =
        effect.applyTo === 'team_total'
          ? asNumber(subject.teamTotal) ?? 0
          : asNumber(subject.points) ?? 0;
      const delta = Math.floor(base * (effect.factor - 1));
      return {
        eventId,
        teamId,
        type: 'RULE_EFFECT',
        source: 'rule',
        pointsDelta: delta,
        idempotencyKey,
        subject: {
          ...baseSubject,
          applyTo: effect.applyTo,
          factor: effect.factor,
        },
      };
    }
    case 'set_bonus':
      return {
        eventId,
        teamId,
        type: 'RULE_EFFECT',
        source: 'rule',
        pointsDelta: effect.points,
        idempotencyKey,
        subject: { ...baseSubject, bonus: effect.bonus },
      };
    case 'decay_apply':
      // 채점 이벤트 없음 — 감쇠는 네이티브 엔진이 적용 (문서화된 결정)
      return null;
    case 'notify':
      // 채점 이벤트 없음 — 알림만 (호출자가 notifications로 전달)
      return null;
  }
}

/**
 * 규칙 오버레이 평가 (순수 함수).
 *
 * 트리거와 일치하고 활성(enabled)인 모든 규칙을 평가한다:
 * 조건은 ANDCombination — 모든 조건 통과 시 효과 적용 (빈 배열 = 조건 없음,
 * 즉 항상 통과). 효과별 채점 이벤트 초안과 알림을 반환한다.
 *
 * 결정성: 같은 입력 → 동일한 이벤트/멱등 키 (P3 속성 테스트로 검증).
 */
export function evaluateRules(
  rules: ScoringRule[],
  trigger: RuleTriggerContext,
): RuleEvaluationResult {
  const events: ScoringEventDraft[] = [];
  const notifications: RuleEvaluationResult['notifications'] = [];

  for (const rule of rules) {
    if (!ruleMatches(rule, trigger.trigger)) continue;

    // AND 시맨틱: 모든 조건이 통과해야 규칙 발동
    const allConditionsPass = rule.conditions.every((condition) =>
      evalCondition(condition, trigger.subject, trigger.context),
    );
    if (!allConditionsPass) continue;

    for (const effect of rule.effects) {
      if (effect.type === 'notify') {
        notifications.push({ channel: effect.channel, message: effect.message });
        continue;
      }
      const draft = effectToDraft(rule, effect, trigger.subject, trigger.trigger);
      if (draft) events.push(draft);
    }
  }

  return { events, notifications };
}