/**
 * 테스트 더블 자체의 순수 단위 테스트 — 계약 준수 동작 확인.
 */
import { describe, expect, it } from 'vitest';
import {
  FakeJeopardyEngine,
  FakeLeaderboard,
  FakeLedger,
  FakePublisher,
  createFakeRulesEvaluator,
} from './fakes.js';

describe('FakeLedger', () => {
  it('멱등 append — 같은 idempotencyKey는 기존 이벤트를 반환', async () => {
    const ledger = new FakeLedger();
    const draft = {
      eventId: 'event-1',
      teamId: 'team-1',
      type: 'FLAG_SOLVED' as const,
      source: 'native' as const,
      pointsDelta: 100,
      idempotencyKey: 'flag:team-1:challenge-1',
      subject: {},
    };
    const first = await ledger.append([draft]);
    const second = await ledger.append([draft]);
    expect(first).toHaveLength(1);
    expect(second[0].id).toBe(first[0].id);
    expect(ledger.events).toHaveLength(1);
    expect(first[0].pointsDelta).toBe(100);
    expect(first[0].id).toBeGreaterThan(0);
  });

  it('빈 배열 → 빈 결과', async () => {
    const ledger = new FakeLedger();
    expect(await ledger.append([])).toEqual([]);
  });
});

describe('FakeJeopardyEngine', () => {
  const baseInput = {
    event: {
      id: 'event-1',
      slug: 'test-event',
      config: {
        teamPlay: 'team' as const,
        jeopardy: {
          flagNormalization: { trim: true, caseInsensitive: false },
        },
        rateLimits: { submissionsPerMinPerTeam: 60 },
      },
      scoringRules: [],
      startsAt: null,
    },
    team: { id: 'team-1', slug: 'red' },
    challenge: {
      id: 'challenge-1',
      slug: 'chal-1',
      points: 100,
      category: 'web',
      config: {
        flag: { type: 'static' as const, value: 'FLAGSTORM{abc}' },
        hints: [],
      },
      createdAt: new Date(),
    },
    submissionId: 'sub-1',
    isFirstSolveForTeam: true,
    isFirstBloodOverall: true,
    now: new Date(),
    eventSecret: 'secret',
  };

  it('정규화 후 정적 플래그 검증', () => {
    const engine = new FakeJeopardyEngine();
    const exact = engine.validateFlag({
      flag: { type: 'static', value: 'FLAGSTORM{abc}' },
      submitted: 'FLAGSTORM{abc}',
      normalization: { trim: true, caseInsensitive: false },
      teamSlug: 'red',
      challengeSlug: 'chal-1',
      eventSecret: 's',
    });
    expect(exact.correct).toBe(true);

    const trimmed = engine.validateFlag({
      flag: { type: 'static', value: 'FLAGSTORM{abc}' },
      submitted: '  FLAGSTORM{abc}  ',
      normalization: { trim: true, caseInsensitive: false },
      teamSlug: 'red',
      challengeSlug: 'chal-1',
      eventSecret: 's',
    });
    expect(trimmed.correct).toBe(true);
    expect(trimmed.normalized).toBe('FLAGSTORM{abc}');

    const caseInsensitive = engine.validateFlag({
      flag: { type: 'static', value: 'FLAGSTORM{abc}' },
      submitted: 'flagstorm{ABC}',
      normalization: { trim: true, caseInsensitive: true },
      teamSlug: 'red',
      challengeSlug: 'chal-1',
      eventSecret: 's',
    });
    expect(caseInsensitive.correct).toBe(true);

    const wrong = engine.validateFlag({
      flag: { type: 'static', value: 'FLAGSTORM{abc}' },
      submitted: 'FLAGSTORM{xyz}',
      normalization: { trim: true, caseInsensitive: false },
      teamSlug: 'red',
      challengeSlug: 'chal-1',
      eventSecret: 's',
    });
    expect(wrong.correct).toBe(false);
  });

  it('computeSolveEvents — FLAG_SOLVED + 퍼스트 블러드 시 FIRST_BLOOD', async () => {
    const engine = new FakeJeopardyEngine();
    const drafts = await engine.computeSolveEvents(baseInput);
    expect(drafts.map((d) => d.type)).toEqual(['FLAG_SOLVED', 'FIRST_BLOOD']);
    expect(drafts[0].pointsDelta).toBe(100);
    expect(drafts[1].pointsDelta).toBe(0); // 보너스 미설정 → 0
    expect(drafts[0].idempotencyKey).toBe('flag:team-1:challenge-1');

    // 퍼스트 블러드 아님 → FLAG_SOLVED만
    const noBlood = await engine.computeSolveEvents({
      ...baseInput,
      isFirstBloodOverall: false,
    });
    expect(noBlood.map((d) => d.type)).toEqual(['FLAG_SOLVED']);
  });
});

describe('FakeLeaderboard', () => {
  it('applyScoringEvent 누적 + getLeaderboard 정렬', async () => {
    const lb = new FakeLeaderboard();
    await lb.applyScoringEvent('event-1', { teamId: 'team-a', type: 'FLAG_SOLVED', pointsDelta: 100, id: 1 });
    await lb.applyScoringEvent('event-1', { teamId: 'team-b', type: 'FLAG_SOLVED', pointsDelta: 200, id: 2 });
    await lb.applyScoringEvent('event-1', { teamId: 'team-a', type: 'FIRST_BLOOD', pointsDelta: 50, id: 3 });

    const result = await lb.getLeaderboard('any-slug', 'team-a');
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0].teamId).toBe('team-b'); // 200점
    expect(result.entries[0].rank).toBe(1);
    expect(result.entries[1].teamId).toBe('team-a'); // 150점
    expect(result.myTeam?.teamId).toBe('team-a');
    expect(result.myTeam?.total).toBe(150);
    expect(lb.applied).toHaveLength(3);
  });

  it('presetEntries — 사전 설정 항목 반환', async () => {
    const lb = new FakeLeaderboard();
    lb.presetEntries('my-event', [
      {
        rank: 1,
        teamId: 'team-x',
        teamSlug: 'x',
        teamName: 'X',
        total: 999,
        breakdown: { jeopardy: 999, attack: 0, defense: 0, koth: 0, bonus: 0, penalty: 0 },
      },
    ]);
    const result = await lb.getLeaderboard('my-event');
    expect(result.entries[0].total).toBe(999);
    expect(result.myTeam).toBeNull(); // myTeamId 미지정
  });
});

describe('FakePublisher / createFakeRulesEvaluator', () => {
  it('퍼블리셔 호출 기록', async () => {
    const pub = new FakePublisher();
    await pub.publishFeedItem('evt', { at: 'now', kind: 'flag_solved', text: 'x' });
    await pub.publishAnnouncement('evt', {
      id: 'a1',
      eventId: 'e1',
      title: 't',
      body: 'b',
      priority: 'info',
      publishedAt: null,
      createdBy: 'u1',
    });
    expect(pub.feedItems).toHaveLength(1);
    expect(pub.announcements).toHaveLength(1);
  });

  it('규칙 평가기 — 호출 기록 + 컨텍스트 id로 초안 완성', async () => {
    const rules = createFakeRulesEvaluator([
      { type: 'RULE_EFFECT', pointsDelta: 25 },
    ]);
    const result = await rules([], {
      trigger: 'flag_submitted',
      subject: { category: 'web' },
      context: { eventId: 'event-9', teamId: 'team-9' },
    });
    expect(rules.calls).toHaveLength(1);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].eventId).toBe('event-9');
    expect(result.events[0].teamId).toBe('team-9');
    expect(result.events[0].pointsDelta).toBe(25);
    expect(result.events[0].source).toBe('rule');
  });
});