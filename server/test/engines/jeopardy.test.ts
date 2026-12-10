/**
 * Jeopardy 엔진 순수 단위 테스트 (DB 불필요).
 * 대상: normalizeFlag, validateFlag, computeDecayedPoints,
 *       computeSolveEvents, computeHintPurchaseEvents
 */
import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import type { ChallengeConfig, EventConfig, ScoringRule } from '@flagstorm/shared';
import { mergeEventConfig } from '@flagstorm/shared';
import type { JeopardySolveInput } from '../../src/engines/types.js';
import {
  computeDecayedPoints,
  computeHintPurchaseEvents,
  computeSolveEvents,
  normalizeFlag,
  validateFlag,
} from '../../src/engines/jeopardy.js';

// ── 픽스처 ─────────────────────────────────────────────

function makeChallengeConfig(
  overrides: Partial<ChallengeConfig> = {},
): ChallengeConfig {
  return {
    flag: { type: 'static', value: 'flag{test_flag}' },
    hints: [],
    ...overrides,
  };
}

function makeEventConfig(overrides: Partial<EventConfig> = {}): EventConfig {
  return { ...mergeEventConfig(), ...overrides };
}

function makeSolveInput(
  overrides: Partial<JeopardySolveInput> = {},
): JeopardySolveInput {
  const publishedAt = new Date('2026-01-01T00:00:00Z');
  return {
    event: {
      id: '11111111-1111-1111-1111-111111111111',
      slug: 'test-event',
      config: makeEventConfig(),
      scoringRules: [] as ScoringRule[],
      startsAt: publishedAt,
    },
    team: { id: '22222222-2222-2222-2222-222222222222', slug: 'team-alpha' },
    challenge: {
      id: '33333333-3333-3333-3333-333333333333',
      slug: 'easy-web',
      points: 100,
      category: 'web',
      config: makeChallengeConfig(),
      createdAt: publishedAt,
    },
    submissionId: '44444444-4444-4444-4444-444444444444',
    isFirstSolveForTeam: true,
    isFirstBloodOverall: true,
    now: new Date('2026-01-01T00:30:00Z'),
    eventSecret: 'event-secret-xyz',
    ...overrides,
  };
}

// ── normalizeFlag ──────────────────────────────────────

describe('normalizeFlag', () => {
  it('trims when configured', () => {
    expect(normalizeFlag('  flag{x}  ', { trim: true, caseInsensitive: false })).toBe('flag{x}');
  });

  it('lowercases when caseInsensitive', () => {
    expect(normalizeFlag('FLAG{X}', { trim: false, caseInsensitive: true })).toBe('flag{x}');
  });

  it('applies both', () => {
    expect(normalizeFlag('  FLAG{X}  ', { trim: true, caseInsensitive: true })).toBe('flag{x}');
  });

  it('applies neither', () => {
    expect(normalizeFlag('  FLAG{X}  ', { trim: false, caseInsensitive: false })).toBe('  FLAG{X}  ');
  });
});

// ── validateFlag ───────────────────────────────────────

describe('validateFlag — static', () => {
  const config = { type: 'static' as const, value: 'flag{Static_Flag}' };

  it('exact match after normalization', () => {
    const payload = normalizeFlag('  flag{static_flag}  ', { trim: true, caseInsensitive: true });
    expect(
      validateFlag(config, payload, 't', 'c', 's', { trim: true, caseInsensitive: true }),
    ).toBe(true);
  });

  it('rejects mismatched flag', () => {
    expect(
      validateFlag(config, 'flag{wrong}', 't', 'c', 's', { trim: true, caseInsensitive: true }),
    ).toBe(false);
  });

  it('case-sensitive norm rejects case difference', () => {
    expect(
      validateFlag(config, 'flag{static_flag}', 't', 'c', 's', { trim: true, caseInsensitive: false }),
    ).toBe(false);
  });

  it('missing value → false', () => {
    expect(
      validateFlag({ type: 'static' }, 'anything', 't', 'c', 's'),
    ).toBe(false);
  });
});

describe('validateFlag — regex', () => {
  it('matches valid pattern', () => {
    const config = { type: 'regex' as const, pattern: '^flag\\{[a-z]+\\}$' };
    expect(validateFlag(config, 'flag{hello}', 't', 'c', 's')).toBe(true);
    expect(validateFlag(config, 'flag{HELLO}', 't', 'c', 's')).toBe(false);
  });

  it('rejects nested quantifier pattern (ReDoS guard)', () => {
    // (a+)+ — 수량사 그룹에 수량사 적용: 중첩 수량사
    const config = { type: 'regex' as const, pattern: '^(a+)+$' };
    expect(validateFlag(config, 'aaaab', 't', 'c', 's')).toBe(false);
  });

  it('rejects (a+)+b style nested quantifier with trailing atom', () => {
    expect(validateFlag({ type: 'regex', pattern: '^(a+)+b$' }, 'aaab', 't', 'c', 's')).toBe(false);
  });

  it('rejects ambiguous alternation: (x|x|y)*z style (identical choices)', () => {
    // 동일 선택지 'x' 반복 — 지수 백트래킹 위험
    expect(validateFlag({ type: 'regex', pattern: '^(x|x|y)*z$' }, 'xyz', 't', 'c', 's')).toBe(false);
  });

  it('rejects common-prefix alternation: (a|ab)+ style', () => {
    expect(validateFlag({ type: 'regex', pattern: '^(a|ab)+$' }, 'aab', 't', 'c', 's')).toBe(false);
  });

  it('rejects epsilon-choice alternation: (a|)+ style', () => {
    // 빈 선택지 → 공허 반복 경로
    expect(validateFlag({ type: 'regex', pattern: '^(a|)+$' }, 'aaa', 't', 'c', 's')).toBe(false);
  });

  it('accepts disjoint alternations (safe patterns pass the guard)', () => {
    // (a|b)+ — 선택지 간 공통 접두어/접미어 없음 → 가드 통과
    expect(validateFlag({ type: 'regex', pattern: '^(a|b)+$' }, 'abab', 't', 'c', 's')).toBe(true);
    expect(validateFlag({ type: 'regex', pattern: '^(a|b)+$' }, 'abc', 't', 'c', 's')).toBe(false);
    expect(validateFlag({ type: 'regex', pattern: '^(cat|dog|bird)*$' }, 'catdogbird', 't', 'c', 's')).toBe(true);
    expect(validateFlag({ type: 'regex', pattern: '^(ab|ba)+$' }, 'abba', 't', 'c', 's')).toBe(true);
  });

  it('rejects nested-group body ambiguity: (a(b|bc)c)+ style', () => {
    // 중첩 그룹 내 선택지 'b'/'bc' 공통 접두어 — 재귀 모호성 검사로 거부
    expect(validateFlag({ type: 'regex', pattern: '^(a(b|bc)c)+$' }, 'abcbc', 't', 'c', 's')).toBe(false);
  });

  it('rejects (a+)+ family (nested quantifier regression)', () => {
    expect(validateFlag({ type: 'regex', pattern: '^(a+)*b$' }, 'aab', 't', 'c', 's')).toBe(false);
    expect(validateFlag({ type: 'regex', pattern: '^(a*)+$' }, 'aaa', 't', 'c', 's')).toBe(false);
    expect(validateFlag({ type: 'regex', pattern: '^(ab+)+c$' }, 'abbc', 't', 'c', 's')).toBe(false);
    expect(validateFlag({ type: 'regex', pattern: '^((a+)b)+$' }, 'aab', 't', 'c', 's')).toBe(false);
    expect(validateFlag({ type: 'regex', pattern: '^(a|b+)+$' }, 'abb', 't', 'c', 's')).toBe(false); // 선택지 내 수량사
  });

  it('rejects quantifier propagation through unquantified subgroups', () => {
    // 내부 (b+)의 수량사가 외부 그룹 본문으로 전파 → 중첩 수량사
    expect(validateFlag({ type: 'regex', pattern: '^(a(b+)c)+$' }, 'abc', 't', 'c', 's')).toBe(false);
    expect(validateFlag({ type: 'regex', pattern: '^(x(a+)y)*$' }, 'xay', 't', 'c', 's')).toBe(false);
    // 수량사가 없는 중첩 그룹은 허용: (a(b)c)+ — 본문에 수량사 없음
    expect(validateFlag({ type: 'regex', pattern: '^(a(b)c)+$' }, 'abc', 't', 'c', 's')).toBe(true);
    expect(validateFlag({ type: 'regex', pattern: '^(a(b)c)+$' }, 'abbc', 't', 'c', 's')).toBe(false); // 매칭 실패(가드 아님)
  });

  it('classic ReDoS patterns return fast (guard rejects before regex test)', () => {
    // 가드 없으면 긴 비매칭 입력에서 지수 백트래킹 — 가드 있으면 O(1) 거부
    const start = performance.now();
    expect(validateFlag({ type: 'regex', pattern: '^(a+)+$' }, 'a'.repeat(40) + '!', 't', 'c', 's')).toBe(false);
    expect(validateFlag({ type: 'regex', pattern: '^(a|ab)+$' }, 'a'.repeat(40), 't', 'c', 's')).toBe(false);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it('accepts non-nested quantified group', () => {
    const config = { type: 'regex' as const, pattern: '^(ab)+$' };
    expect(validateFlag(config, 'abab', 't', 'c', 's')).toBe(true);
    expect(validateFlag(config, 'aba', 't', 'c', 's')).toBe(false);
  });

  it('rejects invalid regex without throwing', () => {
    const config = { type: 'regex' as const, pattern: '^(flag{unclosed$' };
    expect(() => validateFlag(config, 'flag{x}', 't', 'c', 's')).not.toThrow();
    expect(validateFlag(config, 'flag{x}', 't', 'c', 's')).toBe(false);
  });

  it('rejects pattern longer than 200 chars (ReDoS guard)', () => {
    // 201자 패턴: 매칭 가능한 페이로드여도 길이 가드에 거부됨
    const longPattern = 'a'.repeat(201);
    expect(
      validateFlag({ type: 'regex', pattern: longPattern }, 'a'.repeat(201), 't', 'c', 's'),
    ).toBe(false);
    // 200자 패턴: 가드 통과 + 정상 매칭
    const okPattern = 'a'.repeat(200);
    expect(
      validateFlag({ type: 'regex', pattern: okPattern }, 'a'.repeat(200), 't', 'c', 's'),
    ).toBe(true);
  });

  it('missing pattern → false', () => {
    expect(validateFlag({ type: 'regex' }, 'x', 't', 'c', 's')).toBe(false);
  });
});

describe('validateFlag — dynamic_hmac', () => {
  const secret = 'top-secret';
  const teamSlug = 'team-alpha';
  const challengeSlug = 'hard-crypto';
  const expectedDigest = createHmac('sha256', secret)
    .update(`${teamSlug}:${challengeSlug}`)
    .digest('hex')
    .slice(0, 32);
  const expectedFlag = `flag{${expectedDigest}}`;

  it('accepts correct HMAC flag', () => {
    expect(
      validateFlag({ type: 'dynamic_hmac' }, expectedFlag, teamSlug, challengeSlug, secret),
    ).toBe(true);
  });

  it('compares case-insensitively after normalization', () => {
    expect(
      validateFlag(
        { type: 'dynamic_hmac' },
        `  FLAG{${expectedDigest.toUpperCase()}}  `,
        teamSlug,
        challengeSlug,
        secret,
      ),
    ).toBe(true);
  });

  it('rejects flag for different team', () => {
    const otherDigest = createHmac('sha256', secret)
      .update(`team-beta:${challengeSlug}`)
      .digest('hex')
      .slice(0, 32);
    expect(
      validateFlag({ type: 'dynamic_hmac' }, `flag{${otherDigest}}`, teamSlug, challengeSlug, secret),
    ).toBe(false);
  });

  it('rejects wrong secret', () => {
    expect(
      validateFlag({ type: 'dynamic_hmac' }, expectedFlag, teamSlug, challengeSlug, 'wrong-secret'),
    ).toBe(false);
  });
});

// ── computeDecayedPoints ───────────────────────────────

describe('computeDecayedPoints', () => {
  const publishedAt = new Date('2026-01-01T00:00:00Z');

  it('decay none → full points', () => {
    const challenge = { points: 200, config: makeChallengeConfig() };
    expect(computeDecayedPoints(challenge, publishedAt, new Date('2026-01-02T00:00:00Z'))).toBe(200);
  });

  it('linear: decays per elapsed hour (floor)', () => {
    const challenge = {
      points: 100,
      config: makeChallengeConfig({ decay: { type: 'linear', params: { pointsPerHour: 10 } } }),
    };
    // 90분 경과 → 10 * 1.5 = 15 감점 → 85
    expect(computeDecayedPoints(challenge, publishedAt, new Date('2026-01-01T01:30:00Z'))).toBe(85);
    // 1시간 59분 → floor(10 * 1.9833) = 19 감점 → 81
    expect(computeDecayedPoints(challenge, publishedAt, new Date('2026-01-01T01:59:00Z'))).toBe(81);
  });

  it('linear: never below 10% floor', () => {
    const challenge = {
      points: 100,
      config: makeChallengeConfig({ decay: { type: 'linear', params: { pointsPerHour: 50 } } }),
    };
    // 48시간 → 2400 감점분 → 10% 하한(10)으로 클램프
    expect(computeDecayedPoints(challenge, publishedAt, new Date('2026-01-03T00:00:00Z'))).toBe(10);
  });

  it('step: decays per completed interval (floor)', () => {
    const challenge = {
      points: 100,
      config: makeChallengeConfig({
        decay: { type: 'step', params: { stepPoints: 15, intervalMin: 30 } },
      }),
    };
    // 45분 경과 → 1완전 인터벌 → 15 감점 → 85
    expect(computeDecayedPoints(challenge, publishedAt, new Date('2026-01-01T00:45:00Z'))).toBe(85);
    // 90분 → 3완전 인터벌 → 45 감점 → 55
    expect(computeDecayedPoints(challenge, publishedAt, new Date('2026-01-01T01:30:00Z'))).toBe(55);
  });

  it('step: never below 10% floor', () => {
    const challenge = {
      points: 100,
      config: makeChallengeConfig({
        decay: { type: 'step', params: { stepPoints: 25, intervalMin: 10 } },
      }),
    };
    // 10시간 = 600분 → 60인터벌 × 25 = 1500 감점 → 하한 10
    expect(computeDecayedPoints(challenge, publishedAt, new Date('2026-01-01T10:00:00Z'))).toBe(10);
  });

  it('now before publishedAt → treated as zero elapsed', () => {
    const challenge = {
      points: 100,
      config: makeChallengeConfig({ decay: { type: 'linear', params: { pointsPerHour: 10 } } }),
    };
    expect(computeDecayedPoints(challenge, publishedAt, new Date('2025-12-31T00:00:00Z'))).toBe(100);
  });

  it('missing decay params → no decay (defensive)', () => {
    const challenge = {
      points: 100,
      config: makeChallengeConfig({ decay: { type: 'linear' } }),
    };
    expect(computeDecayedPoints(challenge, publishedAt, new Date('2026-01-02T00:00:00Z'))).toBe(100);
  });
});

// ── computeSolveEvents ─────────────────────────────────

describe('computeSolveEvents', () => {
  it('first blood overall → FLAG_SOLVED + FIRST_BLOOD with correct keys', () => {
    const input = makeSolveInput();
    const drafts = computeSolveEvents(input);

    expect(drafts).toHaveLength(2);
    const [flagSolved, firstBlood] = drafts;

    expect(flagSolved.type).toBe('FLAG_SOLVED');
    expect(flagSolved.pointsDelta).toBe(100);
    expect(flagSolved.idempotencyKey).toBe(`flag:${input.team.id}:${input.challenge.id}`);
    expect(flagSolved.source).toBe('native');
    expect(flagSolved.eventId).toBe(input.event.id);
    expect(flagSolved.teamId).toBe(input.team.id);
    expect(flagSolved.subject).toEqual({
      challengeSlug: 'easy-web',
      category: 'web',
      mode: 'jeopardy',
    });

    // 이벤트 수준 firstBloodBonus = 0 (기본 설정) → delta 0이어도 기록
    expect(firstBlood.type).toBe('FIRST_BLOOD');
    expect(firstBlood.pointsDelta).toBe(0);
    expect(firstBlood.idempotencyKey).toBe(`fb:${input.challenge.id}`);
  });

  it('challenge-level firstBloodBonus overrides event-level', () => {
    const input = makeSolveInput({
      challenge: {
        ...makeSolveInput().challenge,
        config: makeChallengeConfig({ firstBloodBonus: 50 }),
      },
    });
    // 이벤트 기본도 30으로 설정
    input.event.config = makeEventConfig({
      jeopardy: {
        ...mergeEventConfig().jeopardy!,
        firstBloodBonus: 30,
      },
    });
    const fb = computeSolveEvents(input).find((d) => d.type === 'FIRST_BLOOD');
    expect(fb?.pointsDelta).toBe(50);
  });

  it('event-level firstBloodBonus used when challenge has none', () => {
    const input = makeSolveInput();
    input.event.config = makeEventConfig({
      jeopardy: { ...mergeEventConfig().jeopardy!, firstBloodBonus: 25 },
    });
    const fb = computeSolveEvents(input).find((d) => d.type === 'FIRST_BLOOD');
    expect(fb?.pointsDelta).toBe(25);
  });

  it('no FIRST_BLOOD when not first blood overall', () => {
    const input = makeSolveInput({ isFirstBloodOverall: false });
    const drafts = computeSolveEvents(input);
    expect(drafts.map((d) => d.type)).toEqual(['FLAG_SOLVED']);
  });

  it('SECOND_BLOOD emitted for non-first solver when configured, key sb:{challengeId}', () => {
    const input = makeSolveInput({ isFirstBloodOverall: false });
    input.event.config = makeEventConfig({
      jeopardy: { ...mergeEventConfig().jeopardy!, secondBloodBonus: 40 },
    });
    const sb = computeSolveEvents(input).find((d) => d.type === 'SECOND_BLOOD');
    expect(sb).toBeDefined();
    expect(sb?.pointsDelta).toBe(40);
    expect(sb?.idempotencyKey).toBe(`sb:${input.challenge.id}`);
  });

  it('no SECOND_BLOOD for first-blood solver', () => {
    const input = makeSolveInput({ isFirstBloodOverall: true });
    input.event.config = makeEventConfig({
      jeopardy: { ...mergeEventConfig().jeopardy!, secondBloodBonus: 40 },
    });
    const drafts = computeSolveEvents(input);
    expect(drafts.find((d) => d.type === 'SECOND_BLOOD')).toBeUndefined();
    expect(drafts.find((d) => d.type === 'FIRST_BLOOD')).toBeDefined();
  });

  it('no SECOND_BLOOD when not configured', () => {
    const input = makeSolveInput({ isFirstBloodOverall: false });
    const drafts = computeSolveEvents(input);
    expect(drafts.find((d) => d.type === 'SECOND_BLOOD')).toBeUndefined();
  });

  it('FLAG_SOLVED delta reflects decay', () => {
    const publishedAt = new Date('2026-01-01T00:00:00Z');
    const input = makeSolveInput({
      challenge: {
        ...makeSolveInput().challenge,
        createdAt: publishedAt,
        points: 100,
        config: makeChallengeConfig({
          decay: { type: 'linear', params: { pointsPerHour: 20 } },
        }),
      },
      now: new Date('2026-01-01T02:00:00Z'), // 2시간 → 40 감점 → 60
    });
    const flagSolved = computeSolveEvents(input).find((d) => d.type === 'FLAG_SOLVED');
    expect(flagSolved?.pointsDelta).toBe(60);
  });

  it('deterministic: same input → same drafts (keys included)', () => {
    const input = makeSolveInput();
    expect(computeSolveEvents(input)).toEqual(computeSolveEvents(input));
  });
});

// ── computeHintPurchaseEvents ──────────────────────────

describe('computeHintPurchaseEvents', () => {
  const challenge = {
    id: '33333333-3333-3333-3333-333333333333',
    eventId: '11111111-1111-1111-1111-111111111111',
    slug: 'easy-web',
    category: 'web',
    config: makeChallengeConfig({
      hints: [
        { id: 'h1', text: '첫 번째 힌트', cost: 20 },
        { id: 'h2', text: '두 번째 힌트', cost: 35 },
      ],
    }),
  };

  it('emits HINT_COST with negative delta and deterministic key', () => {
    const drafts = computeHintPurchaseEvents(challenge, 'h2', 'team-1');
    expect(drafts).toHaveLength(1);
    const [draft] = drafts;
    expect(draft.type).toBe('HINT_COST');
    expect(draft.pointsDelta).toBe(-35);
    expect(draft.idempotencyKey).toBe(`hint:team-1:${challenge.id}:h2`);
    expect(draft.source).toBe('native');
    expect(draft.eventId).toBe(challenge.eventId);
    expect(draft.teamId).toBe('team-1');
    expect(draft.subject).toMatchObject({ challengeSlug: 'easy-web', category: 'web', mode: 'jeopardy', hintId: 'h2' });
  });

  it('zero-cost hint → delta 0', () => {
    const drafts = computeHintPurchaseEvents(
      { ...challenge, config: makeChallengeConfig({ hints: [{ id: 'hz', text: 'x', cost: 0 }] }) },
      'hz',
      'team-1',
    );
    expect(drafts[0]?.pointsDelta).toBe(0);
  });

  it('unknown hintId → empty array (no throw)', () => {
    expect(computeHintPurchaseEvents(challenge, 'nope', 'team-1')).toEqual([]);
  });
});