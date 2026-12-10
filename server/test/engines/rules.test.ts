/**
 * 규칙 오버레이 엔진 순수 단위 테스트 (DB 불필요).
 * 대상: evaluateRules — 조건 연산자별, 효과별, AND 시맨틱, 결정성.
 */
import { describe, expect, it } from 'vitest';
import type {
  RuleCondition,
  RuleEffect,
  RuleTrigger,
  ScoringRule,
} from '@flagstorm/shared';
import type { RuleTriggerContext, RuleUsageState } from '../../src/engines/types.js';
import { evaluateRules } from '../../src/engines/rules.js';

const EVENT_ID = '11111111-1111-1111-1111-111111111111';
const TEAM_ID = '22222222-2222-2222-2222-222222222222';

function makeRule(overrides: Partial<ScoringRule> = {}): ScoringRule {
  return {
    id: 'rule-1',
    name: '테스트 규칙',
    enabled: true,
    trigger: 'flag_submitted',
    conditions: [],
    effects: [{ type: 'add_points', points: 10 }],
    version: 1,
    ...overrides,
  };
}

function makeContext(
  subject: Record<string, unknown> = {},
  context: Record<string, unknown> | undefined = undefined,
): RuleTriggerContext {
  return {
    trigger: 'flag_submitted',
    subject: {
      eventId: EVENT_ID,
      teamId: TEAM_ID,
      uniqueRef: 'sub-001',
      ...subject,
    },
    context,
  };
}

// ── 조건 연산자 ────────────────────────────────────────

describe('evaluateRules — 조건', () => {
  const conditionCase = (
    condition: RuleCondition,
    subject: Record<string, unknown>,
    context?: Record<string, unknown>,
  ) => {
    const rule = makeRule({ conditions: [condition] });
    const result = evaluateRules([rule], makeContext(subject, context));
    return result.events.length > 0;
  };

  it('category eq', () => {
    const c: RuleCondition = { field: 'category', op: 'eq', value: 'web' };
    expect(conditionCase(c, { category: 'web' })).toBe(true);
    expect(conditionCase(c, { category: 'pwn' })).toBe(false);
    expect(conditionCase(c, {})).toBe(false); // 필드 누락 → 실패
  });

  it('category in', () => {
    const c: RuleCondition = { field: 'category', op: 'in', value: ['web', 'pwn'] };
    expect(conditionCase(c, { category: 'pwn' })).toBe(true);
    expect(conditionCase(c, { category: 'crypto' })).toBe(false);
  });

  it('points gte/lte/eq', () => {
    expect(conditionCase({ field: 'points', op: 'gte', value: 100 }, { points: 150 })).toBe(true);
    expect(conditionCase({ field: 'points', op: 'gte', value: 100 }, { points: 99 })).toBe(false);
    expect(conditionCase({ field: 'points', op: 'lte', value: 100 }, { points: 100 })).toBe(true);
    expect(conditionCase({ field: 'points', op: 'lte', value: 100 }, { points: 101 })).toBe(false);
    expect(conditionCase({ field: 'points', op: 'eq', value: 100 }, { points: 100 })).toBe(true);
    expect(conditionCase({ field: 'points', op: 'eq', value: 100 }, { points: 101 })).toBe(false);
    expect(conditionCase({ field: 'points', op: 'gte', value: 100 }, { points: 'x' })).toBe(false);
  });

  it('tag eq (string field or array)', () => {
    const c: RuleCondition = { field: 'tag', op: 'eq', value: 'urgent' };
    expect(conditionCase(c, { tag: 'urgent' })).toBe(true);
    expect(conditionCase(c, { tags: ['hard', 'urgent'] })).toBe(true);
    expect(conditionCase(c, { tags: ['hard'] })).toBe(false);
    expect(conditionCase(c, {})).toBe(false);
  });

  it('team eq (slug forms)', () => {
    const c: RuleCondition = { field: 'team', op: 'eq', value: 'team-alpha' };
    expect(conditionCase(c, { teamSlug: 'team-alpha' })).toBe(true);
    expect(conditionCase(c, { team: 'team-alpha' })).toBe(true);
    expect(conditionCase(c, { team: { id: 'x', slug: 'team-alpha' } })).toBe(true);
    expect(conditionCase(c, { teamSlug: 'team-beta' })).toBe(false);
  });

  it('timeWindow within', () => {
    const startsAt = new Date('2026-01-01T00:00:00Z');
    const c: RuleCondition = {
      field: 'timeWindow',
      op: 'within',
      value: { startMin: 10, endMin: 60 },
    };
    // 30분 경과 → 창 내부
    expect(
      conditionCase(c, {}, { startsAt, now: new Date('2026-01-01T00:30:00Z') }),
    ).toBe(true);
    // 5분 경과 → 하한 미달
    expect(
      conditionCase(c, {}, { startsAt, now: new Date('2026-01-01T00:05:00Z') }),
    ).toBe(false);
    // 90분 경과 → 상한 초과
    expect(
      conditionCase(c, {}, { startsAt, now: new Date('2026-01-01T01:30:00Z') }),
    ).toBe(false);
  });

  it('timeWindow without endMin → upper unbounded', () => {
    const startsAt = new Date('2026-01-01T00:00:00Z');
    const c: RuleCondition = {
      field: 'timeWindow',
      op: 'within',
      value: { startMin: 10 },
    };
    expect(
      conditionCase(c, {}, { startsAt, now: new Date('2026-01-01T05:00:00Z') }),
    ).toBe(true);
    expect(
      conditionCase(c, {}, { startsAt, now: new Date('2026-01-01T00:02:00Z') }),
    ).toBe(false);
  });

  it('timeWindow missing startsAt or fire time → fail', () => {
    const c: RuleCondition = {
      field: 'timeWindow',
      op: 'within',
      value: { startMin: 0 },
    };
    expect(conditionCase(c, { firedAt: new Date() })).toBe(false); // startsAt 없음
    expect(
      conditionCase(c, {}, { startsAt: new Date('2026-01-01T00:00:00Z') }),
    ).toBe(false); // 발생 시각 없음
  });

  it('count gte via subject.count', () => {
    const c: RuleCondition = { field: 'count', op: 'gte', value: 3 };
    expect(conditionCase(c, { count: 5 })).toBe(true);
    expect(conditionCase(c, { count: 3 })).toBe(true);
    expect(conditionCase(c, { count: 2 })).toBe(false);
    expect(conditionCase(c, {})).toBe(false); // count 누락 → 실패
  });

  it('AND semantics: all conditions must pass', () => {
    const rule = makeRule({
      conditions: [
        { field: 'category', op: 'eq', value: 'web' },
        { field: 'points', op: 'gte', value: 100 },
        { field: 'tag', op: 'eq', value: 'urgent' },
      ],
    });
    expect(
      evaluateRules([rule], makeContext({ category: 'web', points: 150, tag: 'urgent' })).events,
    ).toHaveLength(1);
    // 두 번째 조건만 실패
    expect(
      evaluateRules([rule], makeContext({ category: 'web', points: 50, tag: 'urgent' })).events,
    ).toHaveLength(0);
    // 세 번째 조건만 실패
    expect(
      evaluateRules([rule], makeContext({ category: 'web', points: 150, tag: 'chill' })).events,
    ).toHaveLength(0);
  });

  it('empty conditions → rule always fires', () => {
    const result = evaluateRules([makeRule({ conditions: [] })], makeContext());
    expect(result.events).toHaveLength(1);
  });
});

// ── 규칙 매칭 ──────────────────────────────────────────

describe('evaluateRules — 규칙 선택', () => {
  it('skips disabled rules', () => {
    const rule = makeRule({ enabled: false });
    const result = evaluateRules([rule], makeContext());
    expect(result.events).toHaveLength(0);
    expect(result.notifications).toHaveLength(0);
  });

  it('skips rules with different trigger', () => {
    const rule = makeRule({ trigger: 'service_check_ok' });
    const result = evaluateRules([rule], makeContext());
    expect(result.events).toHaveLength(0);
  });

  it('evaluates all matching rules', () => {
    const rules = [
      makeRule({ id: 'r1', effects: [{ type: 'add_points', points: 10 }] }),
      makeRule({ id: 'r2', effects: [{ type: 'add_points', points: 20 }] }),
      makeRule({ id: 'r3', enabled: false, effects: [{ type: 'add_points', points: 99 }] }),
    ];
    const result = evaluateRules(rules, makeContext());
    expect(result.events.map((e) => e.idempotencyKey)).toEqual([
      'rule:r1:11111111-1111-1111-1111-111111111111:sub-001:0:0',
      'rule:r2:11111111-1111-1111-1111-111111111111:sub-001:0:0',
    ]);
  });
});

// ── 효과 ───────────────────────────────────────────────

describe('evaluateRules — 효과', () => {
  it('add_points → RULE_EFFECT event, source rule', () => {
    const rule = makeRule({ effects: [{ type: 'add_points', points: 25 }] });
    const { events, notifications } = evaluateRules([rule], makeContext());
    expect(notifications).toHaveLength(0);
    expect(events).toHaveLength(1);
    const [e] = events;
    expect(e.type).toBe('RULE_EFFECT');
    expect(e.source).toBe('rule');
    expect(e.pointsDelta).toBe(25);
    expect(e.eventId).toBe(EVENT_ID);
    expect(e.teamId).toBe(TEAM_ID);
    expect(e.subject).toMatchObject({ ruleId: 'rule-1', ruleVersion: 1, trigger: 'flag_submitted' });
  });

  it('add_points negative → penalty-capable delta', () => {
    const rule = makeRule({ effects: [{ type: 'add_points', points: -15 }] });
    const { events } = evaluateRules([rule], makeContext());
    expect(events[0]?.pointsDelta).toBe(-15);
  });

  it('multiply applyTo submission: floor(points × (factor − 1))', () => {
    const rule = makeRule({
      effects: [{ type: 'multiply', factor: 1.5, applyTo: 'submission' }],
    });
    // 100점 제출 × 1.5 → +50
    const { events } = evaluateRules([rule], makeContext({ points: 100 }));
    expect(events[0]?.pointsDelta).toBe(50);
    // 99점 → floor(99 × 0.5) = 49 (내림)
    const { events: e2 } = evaluateRules([rule], makeContext({ points: 99 }));
    expect(e2[0]?.pointsDelta).toBe(49);
    // factor 0.5 → 음수 (감쇠)
    const half = makeRule({
      effects: [{ type: 'multiply', factor: 0.5, applyTo: 'submission' }],
    });
    const { events: e3 } = evaluateRules([half], makeContext({ points: 100 }));
    expect(e3[0]?.pointsDelta).toBe(-50);
    // points 누락 → base 0 → delta 0
    const { events: e4 } = evaluateRules([rule], makeContext({}));
    expect(e4[0]?.pointsDelta).toBe(0);
  });

  it('multiply applyTo team_total: floor(teamTotal × (factor − 1))', () => {
    const rule = makeRule({
      effects: [{ type: 'multiply', factor: 2, applyTo: 'team_total' }],
    });
    const { events } = evaluateRules([rule], makeContext({ teamTotal: 350 }));
    expect(events[0]?.pointsDelta).toBe(350); // floor(350 × 1) = 350
    expect(events[0]?.subject).toMatchObject({ applyTo: 'team_total', factor: 2 });
  });

  it('set_bonus → delta = points, subject.bonus = name', () => {
    const rule = makeRule({
      effects: [{ type: 'set_bonus', bonus: 'speed-demon', points: 30 }],
    });
    const { events } = evaluateRules([rule], makeContext());
    expect(events[0]?.pointsDelta).toBe(30);
    expect(events[0]?.subject).toMatchObject({ bonus: 'speed-demon' });
  });

  it('decay_apply → no scoring event (documented: native engine applies decay)', () => {
    const rule = makeRule({
      effects: [{ type: 'decay_apply', decay: { type: 'linear', params: { pointsPerHour: 5 } } }],
    });
    const { events, notifications } = evaluateRules([rule], makeContext());
    expect(events).toHaveLength(0);
    expect(notifications).toHaveLength(0);
  });

  it('notify → notification only, no scoring event', () => {
    const rule = makeRule({
      effects: [
        { type: 'notify', channel: 'feed', message: '첫 풀이!' },
        { type: 'add_points', points: 5 },
      ],
    });
    const { events, notifications } = evaluateRules([rule], makeContext());
    expect(notifications).toEqual([{ channel: 'feed', message: '첫 풀이!' }]);
    expect(events).toHaveLength(1);
    expect(events[0]?.pointsDelta).toBe(5);
  });
});

// ── 결정성 (멱등 키) ───────────────────────────────────

describe('evaluateRules — 멱등 키 결정성', () => {
  it('same trigger evaluated twice → identical keys', () => {
    const rules = [
      makeRule({
        id: 'combo',
        effects: [
          { type: 'add_points', points: 10 },
          { type: 'multiply', factor: 2, applyTo: 'submission' },
        ],
      }),
    ];
    const ctx = makeContext({ category: 'web', points: 100 });
    const first = evaluateRules(rules, ctx);
    const second = evaluateRules(rules, ctx);
    expect(first.events.map((e) => e.idempotencyKey)).toEqual(
      second.events.map((e) => e.idempotencyKey),
    );
    expect(first).toEqual(second);
  });

  it('key format: rule:{ruleId}:{eventId}:{uniqueRef}:{depth}:{effectIndex}', () => {
    const rule = makeRule({ id: 'my-rule' });
    const ctx = makeContext({ uniqueRef: 'ref-42' });
    const { events } = evaluateRules([rule], ctx);
    // 최초 발동은 depth 0 — 재진입 키와 세대를 구분한다 (플레이크 픽스)
    expect(events[0]?.idempotencyKey).toBe(`rule:my-rule:${EVENT_ID}:ref-42:0:0`);
  });

  it('키 스키마 v1 고정 — 리플레이 동일성 (재진입 세대 포함, 동일 입력 → 동일 키)', () => {
    // 보안 라운드2 R2-F1: 현행 키 스키마 v1을 고정한다 — 원장 dedup은 이 키로
    // 재시도/리플레이를 흡수한다 (ADR-004). 스키마를 바꾸려면 백필 또는
    // 관대 dedup 중 하나를 택해야 하며, 이 테스트가 그 필요성을 알려준다.
    const rules = [
      makeRule({
        id: 'schema-a',
        effects: [
          { type: 'add_points', points: 10 },
          { type: 'emit_trigger', trigger: 'manual' },
        ],
      }),
      makeRule({
        id: 'schema-b',
        trigger: 'manual',
        effects: [{ type: 'add_points', points: 20 }],
      }),
    ];
    const ctx = makeContext({ uniqueRef: 'replay-1' });
    const first = evaluateRules(rules, ctx);
    const replay = evaluateRules(rules, ctx);
    // 리플레이 동일성 — 같은 입력 → 같은 이벤트/키 (전 세대)
    expect(replay).toEqual(first);
    expect(first.events.map((e) => e.idempotencyKey)).toEqual([
      `rule:schema-a:${EVENT_ID}:replay-1:0:0`, // 원본 발동 (depth 0)
      `rule:schema-b:${EVENT_ID}:replay-1:1:0`, // 재진입 발동 (depth 1)
    ]);
  });
});

// ── M4 §3.5.1: 우선순위 (priority) ───────────────────────────

describe('evaluateRules M4 — 우선순위 정렬', () => {
  it('높은 priority가 먼저 평가된다 (입력 순서 무관)', () => {
    const low = makeRule({
      id: 'low',
      priority: 0,
      effects: [{ type: 'add_points', points: 10 }],
    });
    const high = makeRule({
      id: 'high',
      priority: 10,
      effects: [{ type: 'add_points', points: 100 }],
    });
    const result = evaluateRules([low, high], makeContext());
    expect(result.events.map((e) => e.subject.ruleId)).toEqual(['high', 'low']);
  });

  it('동률 priority면 rule id 오름차순 (결정적 tie-break)', () => {
    const b = makeRule({
      id: 'b-rule',
      priority: 5,
      effects: [{ type: 'add_points', points: 1 }],
    });
    const a = makeRule({
      id: 'a-rule',
      priority: 5,
      effects: [{ type: 'add_points', points: 2 }],
    });
    const result = evaluateRules([b, a], makeContext());
    expect(result.events.map((e) => e.subject.ruleId)).toEqual(['a-rule', 'b-rule']);
  });

  it('priority 미지정 = 0 (기본값)', () => {
    const noPriority = makeRule({
      id: 'plain',
      effects: [{ type: 'add_points', points: 1 }],
    });
    const prio = makeRule({
      id: 'prio',
      priority: 1,
      effects: [{ type: 'add_points', points: 2 }],
    });
    const result = evaluateRules([noPriority, prio], makeContext());
    expect(result.events.map((e) => e.subject.ruleId)).toEqual(['prio', 'plain']);
  });
});

// ── M4 §3.5.4: 다중 효과 멱등 키 (결함 수정) ──────────────────

describe('evaluateRules M4 — 다중 효과 멱등 키', () => {
  it('효과별 고유 키 — 원본 effects[] 인덱스 접미사 (notify는 키 없이 카운만)', () => {
    const rule = makeRule({
      id: 'multi',
      effects: [
        { type: 'notify', channel: 'feed', message: 'n' }, // 인덱스 0 — 채점 이벤트 없음
        { type: 'add_points', points: 10 }, // :0:1
        { type: 'add_points', points: 20 }, // :0:2
      ],
    });
    const { events } = evaluateRules([rule], makeContext());
    expect(events.map((e) => e.idempotencyKey)).toEqual([
      `rule:multi:${EVENT_ID}:sub-001:0:1`,
      `rule:multi:${EVENT_ID}:sub-001:0:2`,
    ]);
  });

  it('복수 효과 규칙도 재평가 멱등 — 키 공유 결함 수정 (첫 효과만 기록되던 버그)', () => {
    const rules = [
      makeRule({
        id: 'combo',
        effects: [
          { type: 'add_points', points: 10 },
          { type: 'multiply', factor: 2, applyTo: 'submission' },
          { type: 'set_bonus', bonus: 'b', points: 5 },
        ],
      }),
    ];
    const ctx = makeContext({ points: 100 });
    const first = evaluateRules(rules, ctx);
    const second = evaluateRules(rules, ctx);
    expect(first).toEqual(second);
    // 세 효과가 서로 다른 키를 가진다 (원래 결함: 모두 동일 키)
    expect(new Set(first.events.map((e) => e.idempotencyKey)).size).toBe(3);
    expect(first.events.map((e) => e.pointsDelta)).toEqual([10, 100, 5]);
  });
});

// ── M4 §3.5.2: emit_trigger 재진입 체이닝 ─────────────────────

describe('evaluateRules M4 — emit_trigger', () => {
  const emit = (trigger: RuleTrigger) => ({ type: 'emit_trigger' as const, trigger });

  it('emit_trigger → 새 트리거 규칙이 체이닝 발동 (재진입 효과만 원장 기록)', () => {
    const rules = [
      makeRule({
        id: 'chain-a',
        trigger: 'flag_submitted',
        effects: [
          { type: 'add_points', points: 500 },
          emit('manual'),
        ],
      }),
      makeRule({
        id: 'chain-b',
        trigger: 'manual',
        effects: [{ type: 'add_points', points: 250 }],
      }),
    ];
    const result = evaluateRules(rules, makeContext({ points: 600 }));
    // 재진입 효과의 키는 재진입 규칙 id 기준 — 부모 키와 충돌 없음
    expect(result.events.map((e) => e.subject.ruleId)).toEqual(['chain-a', 'chain-b']);
    expect(result.events.map((e) => e.pointsDelta)).toEqual([500, 250]);
    // 재진입 발동은 depth 1 — 부모(chain-a, depth 0)와 세대가 구분된다
    expect(result.events[1]?.idempotencyKey).toBe(`rule:chain-b:${EVENT_ID}:sub-001:1:0`);
    expect(result.suppressed).toEqual([]);
  });

  it('subjectOverrides가 재진입 subject에 병합된다', () => {
    const rules = [
      makeRule({
        id: 'override-a',
        trigger: 'flag_submitted',
        effects: [
          {
            type: 'emit_trigger',
            trigger: 'manual',
            subjectOverrides: { points: 600 },
          },
        ],
      }),
      makeRule({
        id: 'override-b',
        trigger: 'manual',
        conditions: [{ field: 'points', op: 'gte', value: 500 }],
        effects: [{ type: 'add_points', points: 100 }],
      }),
    ];
    // 원본 points 100 → override로 600 → 조건 통과
    const hit = evaluateRules(rules, makeContext({ points: 100 }));
    expect(hit.events.map((e) => e.subject.ruleId)).toEqual(['override-b']);

    // override 없는 버전 + 조건 미달 원본 → 재진입 규칙 미발동
    const rulesNoOverride = [
      makeRule({
        id: 'override-a',
        trigger: 'flag_submitted',
        effects: [emit('manual')],
      }),
      rules[1]!,
    ];
    const miss = evaluateRules(rulesNoOverride, makeContext({ points: 100 }));
    expect(miss.events).toHaveLength(0);
  });

  it('재진입 시 트리거 컨텍스트(startsAt/now)가 보존된다', () => {
    const startsAt = new Date('2026-01-01T00:00:00Z');
    const rules = [
      makeRule({
        id: 'ctx-a',
        trigger: 'flag_submitted',
        effects: [emit('manual')],
      }),
      makeRule({
        id: 'ctx-b',
        trigger: 'manual',
        conditions: [
          { field: 'timeWindow', op: 'within', value: { startMin: 10, endMin: 60 } },
        ],
        effects: [{ type: 'add_points', points: 10 }],
      }),
    ];
    const result = evaluateRules(
      rules,
      makeContext({}, { startsAt, now: new Date('2026-01-01T00:30:00Z') }),
    );
    expect(result.events.map((e) => e.subject.ruleId)).toEqual(['ctx-b']);
  });

  it('깊이 상한(기본 3) 초과 시 재진입 중단 + depth_limit 억제', () => {
    // 체인: r1(flag_submitted) → r2(manual) → r3(phase_started)
    //       → r4(time_elapsed) → r5(service_check_ok)
    const rules: ScoringRule[] = [
      makeRule({ id: 'r1', trigger: 'flag_submitted', effects: [{ type: 'add_points', points: 1 }, emit('manual')] }),
      makeRule({ id: 'r2', trigger: 'manual', effects: [{ type: 'add_points', points: 2 }, emit('phase_started')] }),
      makeRule({ id: 'r3', trigger: 'phase_started', effects: [{ type: 'add_points', points: 3 }, emit('time_elapsed')] }),
      makeRule({ id: 'r4', trigger: 'time_elapsed', effects: [{ type: 'add_points', points: 4 }, emit('service_check_ok')] }),
      makeRule({ id: 'r5', trigger: 'service_check_ok', effects: [{ type: 'add_points', points: 5 }] }),
    ];
    const result = evaluateRules(rules, makeContext());
    // depth 0: r1, 1: r2, 2: r3, 3: r4 — r4의 재진입(depth 4)이 상한 초과
    expect(result.events.map((e) => e.subject.ruleId)).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(result.suppressed).toEqual([
      { ruleId: 'r4', reason: 'depth_limit', detail: 're-entry depth 4 > limit 3' },
    ]);
  });

  it('커스텀 maxDepth 옵션이 재진입 상한을 결정한다', () => {
    const rules = [
      makeRule({ id: 'd1', trigger: 'flag_submitted', effects: [emit('manual')] }),
      makeRule({ id: 'd2', trigger: 'manual', effects: [emit('phase_started')] }),
      makeRule({ id: 'd3', trigger: 'phase_started', effects: [{ type: 'add_points', points: 7 }] }),
    ];
    const result = evaluateRules(rules, makeContext(), { maxDepth: 1 });
    // d1(depth 0) → d2(depth 1) — d2의 재진입은 depth 2 > 1 → 중단 (d3 미발동)
    expect(result.events).toHaveLength(0);
    expect(result.suppressed).toEqual([
      { ruleId: 'd2', reason: 'depth_limit', detail: 're-entry depth 2 > limit 1' },
    ]);
  });

  it('사이클 감지 — 같은 (ruleId, trigger) 쌍의 재발동 skip', () => {
    // ping-pong: cycle-a(flag_submitted) → manual, cycle-b(manual) → flag_submitted
    const rules = [
      makeRule({
        id: 'cycle-a',
        trigger: 'flag_submitted',
        effects: [{ type: 'add_points', points: 1 }, emit('manual')],
      }),
      makeRule({
        id: 'cycle-b',
        trigger: 'manual',
        effects: [{ type: 'add_points', points: 2 }, emit('flag_submitted')],
      }),
    ];
    const result = evaluateRules(rules, makeContext());
    // 각 규칙 1회 발동 — b의 재진입에서 a 쌍이 이미 방문되어 skip (무한 루프 방지)
    expect(result.events.map((e) => e.subject.ruleId)).toEqual(['cycle-a', 'cycle-b']);
    expect(result.suppressed).toEqual([{ ruleId: 'cycle-a', reason: 'cycle' }]);
  });

  it('자기 트리거 재발동(self-emit)도 1회만 발동', () => {
    const rule = makeRule({
      id: 'self',
      trigger: 'manual',
      effects: [{ type: 'add_points', points: 5 }, emit('manual')],
    });
    const ctx: RuleTriggerContext = {
      trigger: 'manual',
      subject: { eventId: EVENT_ID, teamId: TEAM_ID, uniqueRef: 'sub-001' },
    };
    const result = evaluateRules([rule], ctx);
    expect(result.events).toHaveLength(1);
    expect(result.suppressed).toEqual([{ ruleId: 'self', reason: 'cycle' }]);
  });

  it('경로 스코프 — 다른 트리거로 같은 규칙 재발동은 허용', () => {
    // r1(flag_submitted)가 manual과 phase_started를 모두 방출 —
    // 서로 다른 자식 체인은 형제의 방문을 보이지 않는다.
    const rules = [
      makeRule({
        id: 'branch-a',
        trigger: 'flag_submitted',
        effects: [emit('manual'), emit('phase_started')],
      }),
      makeRule({
        id: 'branch-b',
        trigger: 'manual',
        effects: [{ type: 'add_points', points: 1 }],
      }),
      makeRule({
        id: 'branch-c',
        trigger: 'phase_started',
        effects: [{ type: 'add_points', points: 2 }],
      }),
    ];
    const result = evaluateRules(rules, makeContext());
    expect(result.events.map((e) => e.subject.ruleId)).toEqual(['branch-b', 'branch-c']);
    expect(result.suppressed).toEqual([]);
  });

  it('재진입 평가도 결정적 — 같은 입력 두 번 → 동일 결과', () => {
    const rules = [
      makeRule({
        id: 'det-a',
        trigger: 'flag_submitted',
        effects: [
          {
            type: 'emit_trigger',
            trigger: 'manual',
            subjectOverrides: { tag: 'vip' },
          },
        ],
      }),
      makeRule({
        id: 'det-b',
        trigger: 'manual',
        conditions: [{ field: 'tag', op: 'eq', value: 'vip' }],
        effects: [{ type: 'add_points', points: 30 }],
      }),
    ];
    const ctx = makeContext();
    expect(evaluateRules(rules, ctx)).toEqual(evaluateRules(rules, ctx));
  });
});

// ── M4 §3.5.3: 규칙 한계 (limits) ─────────────────────────────

describe('evaluateRules M4 — 한계 (limits)', () => {
  const usageOf = (
    activations: Record<string, number>,
    pointsLastHour: Record<string, number>,
  ): RuleUsageState => ({ activations, pointsLastHour });

  it('maxActivationsPerTrigger 초과 시 효과 생략 + suppressed 기록', () => {
    const rule = makeRule({ id: 'limited', limits: { maxActivationsPerTrigger: 2 } });
    const usage = usageOf({ [`limited:flag_submitted:${TEAM_ID}`]: 2 }, {});
    const result = evaluateRules([rule], makeContext(), { usage });
    expect(result.events).toHaveLength(0);
    expect(result.notifications).toHaveLength(0);
    expect(result.suppressed).toEqual([
      {
        ruleId: 'limited',
        reason: 'max_activations',
        detail: `2 >= 2 (limited:flag_submitted:${TEAM_ID})`,
      },
    ]);
  });

  it('maxActivationsPerTrigger 미만이면 발동', () => {
    const rule = makeRule({ id: 'limited', limits: { maxActivationsPerTrigger: 2 } });
    const usage = usageOf({ [`limited:flag_submitted:${TEAM_ID}`]: 1 }, {});
    const result = evaluateRules([rule], makeContext(), { usage });
    expect(result.events).toHaveLength(1);
    expect(result.suppressed).toEqual([]);
  });

  it('maxPointsPerHour: 직전 1시간 누적 + 이번 계획 양수 점수가 상한 초과면 생략', () => {
    const rule = makeRule({
      id: 'points-cap',
      limits: { maxPointsPerHour: 150 },
      effects: [{ type: 'add_points', points: 100 }],
    });
    // 누적 100 + 계획 100 = 200 > 150 → 생략
    const over = evaluateRules([rule], makeContext(), {
      usage: usageOf({}, { 'points-cap': 100 }),
    });
    expect(over.events).toHaveLength(0);
    expect(over.suppressed).toEqual([
      {
        ruleId: 'points-cap',
        reason: 'max_points_per_hour',
        detail: '100 + 100 > 150',
      },
    ]);
    // 누적 40 + 계획 100 = 140 ≤ 150 → 발동
    const under = evaluateRules([rule], makeContext(), {
      usage: usageOf({}, { 'points-cap': 40 }),
    });
    expect(under.events).toHaveLength(1);
    expect(under.suppressed).toEqual([]);
  });

  it('maxPointsPerHour는 음수 효과(페널티)를 상한 소진으로 계산하지 않는다', () => {
    // 계획 양수 점수 = max(0, delta) 합 — 음수 add_points는 0으로 계산
    const rule = makeRule({
      id: 'neg-cap',
      limits: { maxPointsPerHour: 10 },
      effects: [
        { type: 'add_points', points: 8 },
        { type: 'add_points', points: -50 }, // 페널티 — 양수 합에 기여 없음
      ],
    });
    // 누적 5 + 계획 8 = 13 > 10 → 생략
    const over = evaluateRules([rule], makeContext(), {
      usage: usageOf({}, { 'neg-cap': 5 }),
    });
    expect(over.suppressed).toEqual([
      { ruleId: 'neg-cap', reason: 'max_points_per_hour', detail: '5 + 8 > 10' },
    ]);
    // 누적 1 + 계획 8 = 9 ≤ 10 → 발동 (두 효과 모두 적용)
    const under = evaluateRules([rule], makeContext(), {
      usage: usageOf({}, { 'neg-cap': 1 }),
    });
    expect(under.events.map((e) => e.pointsDelta)).toEqual([8, -50]);
  });

  it('usage 미주입 시 한계 검사 생략 (순수 함수 — 상태 미조회)', () => {
    const rule = makeRule({
      id: 'no-usage',
      limits: { maxActivationsPerTrigger: 1, maxPointsPerHour: 10 },
    });
    const result = evaluateRules([rule], makeContext());
    expect(result.events).toHaveLength(1);
    expect(result.suppressed).toEqual([]);
  });

  it('한계 검사는 주입된 상태를 변경하지 않는다 (순수성)', () => {
    const rule = makeRule({ id: 'pure', limits: { maxActivationsPerTrigger: 5 } });
    const usage = usageOf({ 'pure:flag_submitted:': 0 }, {});
    const snapshot = structuredClone(usage);
    // teamId 없음 → 키의 팀 부분이 빈 문자열
    evaluateRules([rule], makeContext({ teamId: undefined }), { usage });
    expect(usage).toEqual(snapshot);
  });

  it('limits 없는 규칙은 usage가 있어도 한계 검사 없음', () => {
    const rule = makeRule({ id: 'unlimited' });
    const result = evaluateRules([rule], makeContext(), {
      usage: usageOf({}, { unlimited: 999999 }),
    });
    expect(result.events).toHaveLength(1);
  });
});