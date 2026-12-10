/**
 * 규칙 오버레이 엔진 순수 단위 테스트 (DB 불필요).
 * 대상: evaluateRules — 조건 연산자별, 효과별, AND 시맨틱, 결정성.
 */
import { describe, expect, it } from 'vitest';
import type { RuleCondition, RuleEffect, ScoringRule } from '@flagstorm/shared';
import type { RuleTriggerContext } from '../../src/engines/types.js';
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
      'rule:r1:11111111-1111-1111-1111-111111111111:sub-001',
      'rule:r2:11111111-1111-1111-1111-111111111111:sub-001',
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

  it('key format: rule:{ruleId}:{eventId}:{uniqueRef}', () => {
    const rule = makeRule({ id: 'my-rule' });
    const ctx = makeContext({ uniqueRef: 'ref-42' });
    const { events } = evaluateRules([rule], ctx);
    expect(events[0]?.idempotencyKey).toBe(`rule:my-rule:${EVENT_ID}:ref-42`);
  });
});