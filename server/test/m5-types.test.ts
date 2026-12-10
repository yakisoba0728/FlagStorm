/**
 * M5 공유 타입/설정 테스트 (DB 불필요 — 순수 단위).
 * 검증:
 * - mergeEventConfig: cyberRange/training 기본값 + deep merge (부분 지정)
 * - eventConfigInputSchema: M5 섹션 값 범위/열거형 런타임 검증 (NFR-6)
 * - ADR-004 정합: 엔진 초안이 공유 ScoringEventDraft 호환, 멱등 키 결정성,
 *   foldScoringEvents의 range 버킷 폴드 (단조성: 음수는 RANGE_QUOTA_PENALTY만)
 * - m5-types 재-export 정합성 (컴파일타임 + 런타임 상수)
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EVENT_CONFIG,
  eventConfigInputSchema,
  mergeEventConfig,
  trainingPathInputSchema,
  type EventConfig,
} from '@flagstorm/shared';
import type { ScoringEventDraft } from '../src/ledger/types.js';
import { foldScoringEvents } from '../src/ledger/store.js';
import { scoringTypeToBucket } from '../src/realtime/helpers.js';
import {
  computeObjectivePointEvents,
  computeQuotaPenaltyEvents,
  computeUptimeBonusEvents,
  DEFAULT_CYBER_RANGE_CONFIG,
} from '../src/engines/cyberRange.js';
import {
  DEFAULT_LEVEL_THRESHOLDS,
  deriveLevel,
  evaluateBadges,
  solveXpForPath,
} from '../src/engines/training.js';
import type {
  CyberRangeConfig,
  RangeScoringEventType,
  TrainingEventConfig,
} from '../src/api/m5-types.js';

const EVENT_ID = '11111111-1111-1111-1111-111111111111';
const TEAM_ID = '22222222-2222-2222-2222-222222222222';
const TEMPLATE_ID = '33333333-3333-3333-3333-333333333333';
// zod uuid 검증 통과: version nibble [1-8], variant nibble [89abAB]
const CHALLENGE_ID = '44444444-4444-4444-9444-444444444444';

describe('mergeEventConfig — M5 섹션 기본값', () => {
  it('cyberRange 기본값 — plan §3.1.6 (TTL 60/12, 동시 환경 1, 재시작 정책, 채점 10/5)', () => {
    const config = mergeEventConfig();
    expect(config.cyberRange).toEqual(DEFAULT_CYBER_RANGE_CONFIG);
    expect(config.cyberRange).toMatchObject({
      instanceTtl: { idleStopMin: 60, destroyHr: 12 },
      maxConcurrentEnvironments: 1,
      quotas: { cpu: '1', memoryMb: 512, diskMb: 1024 },
      overrunPolicy: 'restart',
      scoring: { enabled: true, uptimeBonusPerHour: 10, quotaPenaltyPoints: 5 },
    });
  });

  it('training 기본값 — plan §3.2.5 (빈 paths, free 힌트, 집계 제외)', () => {
    const config = mergeEventConfig();
    expect(config.training).toEqual({
      paths: [],
      hintPolicy: 'free',
      excludeFromAggregate: true,
    });
  });

  it('cyberRange 부분 지정 — 중첩 기본값 보존 (deep merge)', () => {
    const config = mergeEventConfig({
      cyberRange: { instanceTtl: { idleStopMin: 30 } },
    });
    expect(config.cyberRange!.instanceTtl).toEqual({ idleStopMin: 30, destroyHr: 12 });
    // 섹션 내 다른 필드는 기본값 유지
    expect(config.cyberRange!.maxConcurrentEnvironments).toBe(1);
    expect(config.cyberRange!.scoring).toEqual(DEFAULT_EVENT_CONFIG.cyberRange!.scoring);
  });

  it('training paths 지정 — 배열은 원자적 치환 (deepMergeConfig 배열 규칙)', () => {
    const config = mergeEventConfig({
      training: {
        hintPolicy: 'cost_xp',
        xpCurve: { levelThresholds: [0, 50, 150, 400, 900] },
        paths: [
          {
            slug: 'beginner-web',
            name: 'Beginner Web',
            difficulty: 'beginner',
            challenges: [
              {
                challengeId: CHALLENGE_ID,
                order: 1,
                solutionReveal: { type: 'after_solve' },
              },
            ],
          },
        ],
      },
    });
    expect(config.training!.hintPolicy).toBe('cost_xp');
    expect(config.training!.xpCurve).toEqual({
      levelThresholds: [0, 50, 150, 400, 900],
    });
    expect(config.training!.paths).toHaveLength(1);
    expect(config.training!.paths[0]!.slug).toBe('beginner-web');
    expect(config.training!.excludeFromAggregate).toBe(true); // 기본값 보존
  });

  it('EventConfig 타입 정합 — 기본값이 공유 계약 타입을 만족', () => {
    const config: EventConfig = mergeEventConfig();
    const cr: CyberRangeConfig = config.cyberRange!;
    const tr: TrainingEventConfig = config.training!;
    expect(cr.overrunPolicy).toBe('restart');
    expect(tr.hintPolicy).toBe('free');
  });
});

describe('eventConfigInputSchema — M5 런타임 검증 (NFR-6)', () => {
  it('잘못된 cyberRange 값 거부', () => {
    expect(
      eventConfigInputSchema.safeParse({
        cyberRange: { overrunPolicy: 'explode' },
      }).success,
    ).toBe(false);
    expect(
      eventConfigInputSchema.safeParse({
        cyberRange: { maxConcurrentEnvironments: 0 },
      }).success,
    ).toBe(false);
    expect(
      eventConfigInputSchema.safeParse({
        cyberRange: { quotas: { memoryMb: -5 } },
      }).success,
    ).toBe(false);
    expect(
      eventConfigInputSchema.safeParse({
        cyberRange: { instanceTtl: { idleStopMin: 0 } },
      }).success,
    ).toBe(false);
  });

  it('잘못된 training 값 거부', () => {
    expect(
      eventConfigInputSchema.safeParse({
        training: { hintPolicy: 'cheap' },
      }).success,
    ).toBe(false);
    expect(
      eventConfigInputSchema.safeParse({
        training: {
          paths: [
            {
              slug: 'Bad Slug', // 소문자 영숫자+대시 규칙 위반
              name: 'X',
              difficulty: 'beginner',
              challenges: [],
            },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      eventConfigInputSchema.safeParse({
        training: {
          paths: [
            {
              slug: 'ok-path',
              name: 'OK',
              difficulty: 'ultra', // 5단 티어 외 값
              challenges: [],
            },
          ],
        },
      }).success,
    ).toBe(false);
  });

  it('유효한 M5 설정은 통과', () => {
    const parsed = eventConfigInputSchema.safeParse({
      cyberRange: {
        instanceTtl: { idleStopMin: 90, destroyHr: 24 },
        maxConcurrentEnvironments: 3,
        overrunPolicy: 'notify',
        scoring: { enabled: false, uptimeBonusPerHour: 20, quotaPenaltyPoints: 10 },
      },
      training: {
        hintPolicy: 'cost_xp',
        excludeFromAggregate: false,
        paths: [
          {
            slug: 'mid-track',
            name: 'Mid Track',
            difficulty: 'intermediate',
            challenges: [
              {
                challengeId: CHALLENGE_ID,
                order: 1,
                solutionReveal: { type: 'after_attempts', threshold: 3 },
              },
            ],
            xpPolicy: { solveXp: 120, revealXp: 60 },
          },
        ],
      },
    });
    expect(parsed.success).toBe(true);
  });

  it('trainingPathInputSchema 단독 — solutionReveal 게이팅 정책 4종 허용', () => {
    for (const reveal of [
      { type: 'after_solve' },
      { type: 'after_attempts', threshold: 2 },
      { type: 'time', at: '2026-12-10T00:00:00Z' },
      { type: 'manual' },
    ] as const) {
      const parsed = trainingPathInputSchema.safeParse({
        slug: 'p',
        name: 'P',
        difficulty: 'master',
        challenges: [{ challengeId: CHALLENGE_ID, order: 1, solutionReveal: reveal }],
      });
      expect(parsed.success, JSON.stringify(reveal)).toBe(true);
    }
  });
});

describe('ADR-004 정합 — 레인지 채점 이벤트 (멱등/단조/리플레이)', () => {
  it('엔진 초안은 공유 ScoringEventDraft 호환 + RANGE_* 타입 원장에 기록 가능', () => {
    const drafts: ScoringEventDraft[] = [
      ...computeObjectivePointEvents({
        eventId: EVENT_ID,
        teamId: TEAM_ID,
        templateId: TEMPLATE_ID,
        templateVersion: 2,
        objective: { id: 'obj-web', title: 'Deploy web', points: 100 },
      }),
      ...computeUptimeBonusEvents({
        eventId: EVENT_ID,
        teamId: TEAM_ID,
        windowStart: new Date('2026-12-10T00:00:00Z'),
        healthyMinutes: 90,
        uptimeBonusPerHour: 10,
      }),
      ...computeQuotaPenaltyEvents({
        eventId: EVENT_ID,
        teamId: TEAM_ID,
        instanceId: 'inst-1',
        restartCount: 1,
        quotaPenaltyPoints: 5,
      }),
    ];
    expect(drafts).toHaveLength(3);
    const types = drafts.map((d) => d.type);
    expect(types).toEqual([
      'RANGE_OBJECTIVE_POINT',
      'RANGE_UPTIME_BONUS',
      'RANGE_QUOTA_PENALTY',
    ]);
    // 멱등 키 규약 (plan §3.1.4) — 결정적, 리플레이 안전
    expect(drafts[0]!.idempotencyKey).toBe(
      `range-obj:${TEAM_ID}:${TEMPLATE_ID}:2:obj-web`,
    );
    expect(drafts[1]!.idempotencyKey).toBe(
      `range-up:${TEAM_ID}:2026-12-10T00:00:00.000Z`,
    );
    expect(drafts[2]!.idempotencyKey).toBe('range-pen:inst-1:1');
  });

  it('단조성 — 음수 delta는 RANGE_QUOTA_PENALTY만 (나머지는 0 이상)', () => {
    const obj = computeObjectivePointEvents({
      eventId: EVENT_ID,
      teamId: TEAM_ID,
      templateId: TEMPLATE_ID,
      templateVersion: 1,
      objective: { id: 'o', title: 'T', points: 50 },
    })[0]!;
    const up = computeUptimeBonusEvents({
      eventId: EVENT_ID,
      teamId: TEAM_ID,
      windowStart: new Date('2026-12-10T01:00:00Z'),
      healthyMinutes: 60,
      uptimeBonusPerHour: 10,
    })[0]!;
    const pen = computeQuotaPenaltyEvents({
      eventId: EVENT_ID,
      teamId: TEAM_ID,
      instanceId: 'inst-2',
      restartCount: 2,
      quotaPenaltyPoints: 5,
    })[0]!;
    expect(obj.pointsDelta).toBeGreaterThanOrEqual(0);
    expect(up.pointsDelta).toBeGreaterThanOrEqual(0);
    expect(pen.pointsDelta).toBeLessThan(0);
  });

  it('foldScoringEvents — RANGE_* 3종이 range 버킷으로 폴드 (불변식 보존)', () => {
    const drafts = [
      ...computeObjectivePointEvents({
        eventId: EVENT_ID,
        teamId: TEAM_ID,
        templateId: TEMPLATE_ID,
        templateVersion: 1,
        objective: { id: 'o1', title: 'T1', points: 100 },
      }),
      ...computeUptimeBonusEvents({
        eventId: EVENT_ID,
        teamId: TEAM_ID,
        windowStart: new Date('2026-12-10T02:00:00Z'),
        healthyMinutes: 120,
        uptimeBonusPerHour: 10,
      }),
      ...computeQuotaPenaltyEvents({
        eventId: EVENT_ID,
        teamId: TEAM_ID,
        instanceId: 'inst-3',
        restartCount: 1,
        quotaPenaltyPoints: 5,
      }),
    ];
    const breakdown = foldScoringEvents(
      drafts.map((d) => ({ type: d.type, pointsDelta: d.pointsDelta })),
    );
    expect(breakdown.range).toBe(100 + 20 - 5);
    expect(breakdown.jeopardy).toBe(0);
    // 불변식: total = Σ버킷 = Σdelta
    const sum =
      (breakdown.jeopardy ?? 0) +
      (breakdown.attack ?? 0) +
      (breakdown.defense ?? 0) +
      (breakdown.koth ?? 0) +
      (breakdown.bonus ?? 0) +
      (breakdown.penalty ?? 0) +
      (breakdown.range ?? 0);
    expect(sum).toBe(drafts.reduce((acc, d) => acc + d.pointsDelta, 0));
  });

  it('scoringTypeToBucket — RANGE_* 3종 → range 버킷 (리더보드 미러)', () => {
    expect(scoringTypeToBucket('RANGE_OBJECTIVE_POINT')).toBe('range');
    expect(scoringTypeToBucket('RANGE_UPTIME_BONUS')).toBe('range');
    expect(scoringTypeToBucket('RANGE_QUOTA_PENALTY')).toBe('range');
  });

  it('RangeScoringEventType — ScoringEventType의 RANGE_*= 서브셋', () => {
    const rangeTypes: RangeScoringEventType[] = [
      'RANGE_OBJECTIVE_POINT',
      'RANGE_UPTIME_BONUS',
      'RANGE_QUOTA_PENALTY',
    ];
    expect(rangeTypes).toHaveLength(3);
  });
});

describe('M5 타입 재-export 정합성 (m5-types → shared)', () => {
  it('training 엔진 상수 — 레벨 커브/XP가 공유 타입과 정합', () => {
    // 5단 티어 = 5 레벨 커브 (FR-T5)
    expect(DEFAULT_LEVEL_THRESHOLDS).toHaveLength(5);
    const level = deriveLevel(350, { levelThresholds: [...DEFAULT_LEVEL_THRESHOLDS] });
    expect(level.level).toBe(3);
    expect(level.name).toBe('Advanced');
    // 감쇠 없음 (FR-T5) — XP는 문제 점수와 1:1
    expect(solveXpForPath(150)).toBe(150);
    // 배지 평가 순수 함수 — 공유 BadgeDefinitionView 호환 입력
    const candidates = evaluateBadges(
      {
        totalXp: 1000,
        paths: [{ pathSlug: 'p1', solvedCount: 3, totalChallenges: 3 }],
        categoriesSolved: { web: 3 },
      },
      [
        {
          id: 'b1',
          slug: 'xp-1000',
          name: 'XP 1000',
          description: null,
          icon: null,
          category: 'xp_milestone',
          criteria: { type: 'xp_milestone', xp: 1000 },
          eventId: null,
        },
      ],
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.slug).toBe('xp-1000');
  });
});