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
  SuppressedRule,
} from '@flagstorm/shared';
import type { ScoringEventDraft } from '../ledger/types.js';
import type {
  RuleEvaluationResult,
  RuleTriggerContext,
  RuleUsageState,
} from './types.js';

/** emit_trigger 재진입 깊이 기본 상한 (FR-CU5, M4 §3.5.2) */
export const DEFAULT_RULE_DEPTH_LIMIT = 3;

/**
 * evaluateRules 선택 옵션 (M4 확장 — 기존 2-인자 호출과 하위 호환).
 * 한계 검사는 주입된 RuleUsageState로만 수행된다 (순수 함수 유지,
 * 진실 원천은 원장, Redis는 캐시 — M4 §3.5.3).
 */
export interface EvaluateRulesOptions {
  /** 한계 검사 상태 — 미제공 시 한계 검사 생략 */
  usage?: RuleUsageState;
  /** emit_trigger 재진입 깊이 상한 (기본 DEFAULT_RULE_DEPTH_LIMIT = 3) */
  maxDepth?: number;
}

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
 * 멱등 키: `rule:{ruleId}:{subject.eventId}:{subject.uniqueRef}:{depth}:{effectIndex}`
 * — 규칙 id, 트리거 인스턴스 식별자, 재진입 깊이, 효과 인덱스에서 결정적으로
 * 파생된다. 같은 트리거를 두 번 평가해도 같은 키 (원장 dedup). 효과 인덱스는
 * 정렬 전 원본 effects[] 순서 기준(결정적)이므로 채점 효과가 2개 이상인
 * 규칙도 효과별로 고유한 키를 가진다 (M4 §3.5.4 결함 수정 — 이전 형식은 복수
 * 효과 시 키가 공유되어 원장에 첫 효과만 기록됐다).
 *
 * 재진입 깊이(depth) 포함 이유 (플레이크 진단 픽스): emit_trigger 재진입 시
 * effectIndex가 0부터 다시 시작하는데 eventId/uniqueRef는 동일하다. 규칙 id가
 * 중복된 입력에서 원본 발동(depth 0)과 재진입 발동(depth 1+)의 효과가 같은 키
 * (`...:{uniqueRef}:0`)를 공유하면 원장 dedup이 재진입 효과를 유실한다 —
 * depth를 키에 포함하면 재진입 세대가 결정적으로 구분된다 (같은 입력 →
 * 같은 깊이 → 같은 키: ADR-004 리플레이 동일성/멱등성 보존).
 *
 * 입력 계약: 이벤트 내 규칙 id는 유니크해야 한다 (ScoringRule.id는 식별자).
 * 동일 id + 동일 트리거 중복 규칙은 구별 불가능한 발동으로 간주되어 키가
 * 공유된다 (의도된 dedup). 동일 id + 다른 트리거는 depth로 구별된다.
 *
 * 키 스키마 버전 (v1 — 현재 안정 형식):
 * `rule:{ruleId}:{eventId}:{uniqueRef}:{depth}:{effectIndex}` 가 현행 스키마이다
 * (pre-launch — 레거시 형식 행은 없으므로 마이그레이션 불필요). 향후 키
 * 스키마를 변경할 때는 두 접근 중 하나를 택한다:
 * (a) 버전 프릭스를 키에 도입(예: `rule2:...`)하고 기존 행을 백필하거나,
 * (b) dedup이 구/신 형식 키를 모두 인정하는 관대(tolerant) 매칭을 적용한다.
 * 같은 입력 → 같은 키 (리플레이 동일성)은 어떤 스키마에서도 불변이다.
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
 * - emit_trigger: 채점 이벤트 없음 — 평가기 재진입(재귀)만 수행하며,
 *   재진입 평가에서 나온 효과만 원장에 기록된다 (M4 §3.5.2).
 *
 * draft의 eventId/teamId는 subject.eventId(문자열)/subject.teamId(문자열|null)
 * 에서 온다 — 호출자(트리거 발생 계층)가 채워야 하는 계약 필드.
 *
 * @param effectIndex 원본 effects[] 배열에서의 인덱스 (멱등 키 접미사 — 결정적)
 * @param depth emit_trigger 재진입 깊이 (최초 호출 = 0, 재진입마다 +1 — 멱등 키 성분)
 */
function effectToDraft(
  rule: ScoringRule,
  effect: RuleEffect,
  subject: Record<string, unknown>,
  triggerName: RuleTriggerContext['trigger'],
  effectIndex: number,
  depth: number,
): ScoringEventDraft | null {
  const eventId = asString(subject.eventId) ?? '';
  const teamId = asString(subject.teamId) ?? null;
  const idempotencyKey = `rule:${rule.id}:${eventId}:${asString(subject.uniqueRef) ?? ''}:${depth}:${effectIndex}`;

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
        // 비유한 포인트는 0 (방어적 기본값 — zod 경계 밖 호출 대비, 스펙 §7 NaN)
        pointsDelta: Number.isFinite(effect.points) ? effect.points : 0,
        idempotencyKey,
        subject: baseSubject,
      };
    case 'multiply': {
      const base =
        effect.applyTo === 'team_total'
          ? asNumber(subject.teamTotal) ?? 0
          : asNumber(subject.points) ?? 0;
      // 비유한 factor는 1 (무변환 승수)로 취급 — NaN delta 방지
      const factor = Number.isFinite(effect.factor) ? effect.factor : 1;
      const delta = Math.floor(base * (factor - 1));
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
        // 비유한 포인트는 0 (방어적 기본값 — add_points와 동일)
        pointsDelta: Number.isFinite(effect.points) ? effect.points : 0,
        idempotencyKey,
        subject: { ...baseSubject, bonus: effect.bonus },
      };
    case 'decay_apply':
      // 채점 이벤트 없음 — 감쇠는 네이티브 엔진이 적용 (문서화된 결정)
      return null;
    case 'notify':
      // 채점 이벤트 없음 — 알림만 (호출자가 notifications로 전달)
      return null;
    case 'emit_trigger':
      // 채점 이벤트 없음 — 평가기 재진입은 호출자(evaluateRules)가 수행
      return null;
  }
}

/** 재진입 평가 체인 상태 (M4 §3.5.2) — emit_trigger 재진입마다 전달된다 */
interface ChainState {
  /**
   * 경로 스코프 방문 쌍 집합 — key: `${ruleId}\u0000${trigger}`.
   * 같은 쌍이 체인에 이미 있으면 재발동 skip (무한 루프 방지).
   * 경로 스코프이므로 다른 트리거로 같은 규칙 재발동은 허용된다.
   * 불변 Set을 자식 체인에 확장 전달 — 형제 재진입은 서로의 방문을 보이지 않는다.
   */
  visited: ReadonlySet<string>;
  /** 재진입 깊이 (최초 호출 = 0, 재진입마다 +1) */
  depth: number;
}

/** 한계 검사 등 체인 전체가 공유하는 평가 컨텍스트 (가변 수집기) */
interface EvalContext {
  events: ScoringEventDraft[];
  notifications: RuleEvaluationResult['notifications'];
  suppressed: SuppressedRule[];
  usage: RuleUsageState | undefined;
  maxDepth: number;
}

/**
 * 규칙 한계 검사 (FR-CU6, M4 §3.5.3).
 *
 * - maxActivationsPerTrigger: `{ruleId}:{trigger}:{teamId}` 키의 기존 발동
 *   횟수가 상한 이상이면 이번 발동을 생략한다.
 * - maxPointsPerHour: 직전 1시간 누적 양수 점수 + 이번 발동의 계획 양수
 *   점수가 상한을 초과하면 이번 발동을 생략한다.
 *
 * @returns 생략해야 하면 suppressed 기록 + false, 통과하면 true
 */
function checkLimits(
  rule: ScoringRule,
  trigger: RuleTriggerContext,
  plannedPositivePoints: number,
  teamId: string,
  ctx: EvalContext,
): boolean {
  const usage = ctx.usage;
  if (!usage || !rule.limits) return true;

  const { maxActivationsPerTrigger, maxPointsPerHour } = rule.limits;

  if (maxActivationsPerTrigger !== undefined) {
    const key = `${rule.id}:${trigger.trigger}:${teamId}`;
    const count = usage.activations[key] ?? 0;
    if (count >= maxActivationsPerTrigger) {
      ctx.suppressed.push({
        ruleId: rule.id,
        reason: 'max_activations',
        detail: `${count} >= ${maxActivationsPerTrigger} (${key})`,
      });
      return false;
    }
  }

  if (maxPointsPerHour !== undefined) {
    const current = usage.pointsLastHour[rule.id] ?? 0;
    if (current + plannedPositivePoints > maxPointsPerHour) {
      ctx.suppressed.push({
        ruleId: rule.id,
        reason: 'max_points_per_hour',
        detail: `${current} + ${plannedPositivePoints} > ${maxPointsPerHour}`,
      });
      return false;
    }
  }

  return true;
}

/**
 * 체인 1단의 규칙 평가 (재귀 — emit_trigger 재진입).
 *
 * 평가 순서 (FR-CU5, M4 §3.5.1): priority 내림차순(높은 것 우선), 동률이면
 * rule id 오름차순 — 결정적 tie-break. 효과의 원장 기록 순서가 이 순서를
 * 따르므로 리플레이 결정성이 보존된다 (ADR-004 멱등성/리플레이).
 * 문자열 비교는 코드포인트 기준(`localeCompare` 미사용 — 로케일 무관 결정성).
 */
function evalChain(
  rules: ScoringRule[],
  trigger: RuleTriggerContext,
  chain: ChainState,
  ctx: EvalContext,
): void {
  const sorted = [...rules].sort(
    (a, b) =>
      (b.priority ?? 0) - (a.priority ?? 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  for (const rule of sorted) {
    if (!ruleMatches(rule, trigger.trigger)) continue;

    // 사이클 감지: 같은 (ruleId, trigger) 쌍이 경로에 이미 있으면 skip (M4 §3.5.2)
    const pairKey = `${rule.id} ${trigger.trigger}`;
    if (chain.visited.has(pairKey)) {
      ctx.suppressed.push({ ruleId: rule.id, reason: 'cycle' });
      continue;
    }

    // AND 시맨틱: 모든 조건이 통과해야 규칙 발동
    const allConditionsPass = rule.conditions.every((condition) =>
      evalCondition(condition, trigger.subject, trigger.context),
    );
    if (!allConditionsPass) continue;

    // 한계 검사 (FR-CU6) — 계획 양수 점수는 채점 효과의 delta 합에서 파생
    // (multiply는 effectToDraft와 동일한 시맨틱스: floor(base × (factor − 1))).
    // 비유한 포인트/팩터는 effectToDraft와 동일한 폴백(0/1)으로 가드한다 —
    // NaN 합이 한계 비교를 무력화하지 않도록 (스펙 §7 NaN 엣지 케이스).
    const teamId = asString(trigger.subject.teamId) ?? '';
    const plannedPositivePoints = rule.effects.reduce((sum, effect) => {
      switch (effect.type) {
        case 'add_points':
          return sum + Math.max(0, Number.isFinite(effect.points) ? effect.points : 0);
        case 'set_bonus':
          return sum + Math.max(0, Number.isFinite(effect.points) ? effect.points : 0);
        case 'multiply': {
          const base =
            effect.applyTo === 'team_total'
              ? asNumber(trigger.subject.teamTotal) ?? 0
              : asNumber(trigger.subject.points) ?? 0;
          const factor = Number.isFinite(effect.factor) ? effect.factor : 1;
          return sum + Math.max(0, Math.floor(base * (factor - 1)));
        }
        default:
          // decay_apply / notify / emit_trigger — 점수 기여 없음
          return sum;
      }
    }, 0);
    if (!checkLimits(rule, trigger, plannedPositivePoints, teamId, ctx)) continue;

    // 발동 확정 — 자식 체인에는 이 쌍을 방문 기록으로 확장 전달
    const childVisited = new Set(chain.visited);
    childVisited.add(pairKey);

    rule.effects.forEach((effect, effectIndex) => {
      if (effect.type === 'notify') {
        ctx.notifications.push({ channel: effect.channel, message: effect.message });
        return;
      }
      if (effect.type === 'emit_trigger') {
        const nextDepth = chain.depth + 1;
        if (nextDepth > ctx.maxDepth) {
          // 깊이 상한 초과 — 재진입 중단 + 억제 기록 (FR-CU5)
          ctx.suppressed.push({
            ruleId: rule.id,
            reason: 'depth_limit',
            detail: `re-entry depth ${nextDepth} > limit ${ctx.maxDepth}`,
          });
          return;
        }
        // 재진입: 원래 subject 위에 overrides 병합, 컨텍스트는 보존
        evalChain(
          rules,
          {
            trigger: effect.trigger,
            subject: { ...trigger.subject, ...(effect.subjectOverrides ?? {}) },
            context: trigger.context,
          },
          { visited: childVisited, depth: nextDepth },
          ctx,
        );
        return;
      }
      const draft = effectToDraft(
        rule,
        effect,
        trigger.subject,
        trigger.trigger,
        effectIndex,
        chain.depth,
      );
      if (draft) ctx.events.push(draft);
    });
  }
}

/**
 * 규칙 오버레이 평가 (순수 함수).
 *
 * 트리거와 일치하고 활성(enabled)인 모든 규칙을 평가한다:
 * 조건은 ANDCombination — 모든 조건 통과 시 효과 적용 (빈 배열 = 조건 없음,
 * 즉 항상 통과). 효과별 채점 이벤트 초안과 알림을 반환한다.
 *
 * M4 확장 (기존 시맨틱스 불변 — additive):
 * - 평가 순서: priority 내림차순, 동률이면 rule id 오름차순 (§3.5.1)
 * - emit_trigger 효과: 평가기 재진입 (깊이 상한 기본 3 + 경로 스코프
 *   사이클 감지) (§3.5.2)
 * - limits: 주입된 RuleUsageState로 한계 검사, 초과 시 suppressed 기록 (§3.5.3)
 * - 멱등 키에 효과 인덱스 포함 — 복수 효과 규칙의 키 충돌 수정 (§3.5.4)
 *
 * 결정성: 같은 입력 → 동일한 이벤트/멱등 키 (P3 속성 테스트로 검증).
 * 순수성: 입력(rules/trigger/options)을 변경하지 않는다 — 한계 상태는
 * 호출자가 원장 집계로 구성해 주입하고, 발동 후 카운터 갱신은 호출자 책임.
 */
export function evaluateRules(
  rules: ScoringRule[],
  trigger: RuleTriggerContext,
  options: EvaluateRulesOptions = {},
): RuleEvaluationResult {
  const ctx: EvalContext = {
    events: [],
    notifications: [],
    suppressed: [],
    usage: options.usage,
    maxDepth: options.maxDepth ?? DEFAULT_RULE_DEPTH_LIMIT,
  };

  evalChain(
    rules,
    trigger,
    { visited: new Set<string>(), depth: 0 },
    ctx,
  );

  return { events: ctx.events, notifications: ctx.notifications, suppressed: ctx.suppressed };
}