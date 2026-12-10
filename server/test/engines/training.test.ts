/**
 * Training 엔진 순수 단위 테스트 (DB 불필요).
 * 대상: solveXpForPath, revealXpForPath, deriveLevel, evaluateBadges,
 *       filterNewBadges, evaluateSolutionReveal, nextProgressStatus,
 *       serializeTrainingProgressCsv, serializeTrainingProgressJson,
 *       trainingPathSchema
 * 엣지 케이스: XP 감쇠 없음(FR-T5), 레벨 커브 파생, 배지 멱등 후보,
 *              공개 게이팅, CSV 이스케이프.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LEVEL_THRESHOLDS,
  deriveLevel,
  evaluateBadges,
  evaluateSolutionReveal,
  filterNewBadges,
  nextProgressStatus,
  revealXpForPath,
  serializeTrainingProgressCsv,
  serializeTrainingProgressJson,
  solveXpForPath,
  trainingPathSchema,
  type BadgeAwardCandidate,
  type UserTrainingState,
} from '../../src/engines/training.js';
import type { BadgeDefinitionView } from '../../src/api/m5-types.js';

function badge(
  overrides: Partial<BadgeDefinitionView> & { criteria: Record<string, unknown> },
): BadgeDefinitionView {
  return {
    id: overrides.id ?? 'badge-1',
    slug: overrides.slug ?? 'test-badge',
    name: overrides.name ?? 'Test Badge',
    description: overrides.description ?? null,
    icon: overrides.icon ?? null,
    category: overrides.category ?? 'xp_milestone',
    criteria: overrides.criteria,
    eventId: overrides.eventId ?? null,
  };
}

const STATE: UserTrainingState = {
  totalXp: 350,
  paths: [
    { pathSlug: 'web-basics', solvedCount: 3, totalChallenges: 3 },
    { pathSlug: 'pwn-101', solvedCount: 1, totalChallenges: 4 },
  ],
  categoriesSolved: { web: 5, pwn: 2 },
  streakDays: 4,
};

// ── XP (FR-T5 — 감쇠 없음) ───────────────────────────────────────

describe('solveXpForPath / revealXpForPath', () => {
  it('기본 — solve = 문제 점수, reveal = 점수의 50%', () => {
    expect(solveXpForPath(120)).toBe(120);
    expect(revealXpForPath(120)).toBe(60);
  });

  it('경로 xpPolicy 오버라이드', () => {
    const path = { xpPolicy: { solveXp: 200, revealXp: 75 } };
    expect(solveXpForPath(120, path)).toBe(200);
    expect(revealXpForPath(120, path)).toBe(75);
  });

  it('감쇠 없음 — 문제 점수가 XP에 직접 반영 (FR-T5)', () => {
    // 힌트 사용 여부와 무관하게 XP는 문제 점수와 동일
    expect(solveXpForPath(500)).toBe(500);
    expect(solveXpForPath(500, { xpPolicy: undefined })).toBe(500);
  });

  it('비유한 문제 점수 → 0', () => {
    expect(solveXpForPath(Number.NaN)).toBe(0);
    expect(revealXpForPath(Number.NaN)).toBe(0);
  });

  it('음수 문제 점수 → 0 (하한)', () => {
    expect(solveXpForPath(-10)).toBe(0);
    expect(revealXpForPath(-10)).toBe(0);
  });

  it('소수 점수 → 내림', () => {
    expect(solveXpForPath(99.9)).toBe(99);
    expect(revealXpForPath(99.9)).toBe(49); // floor(99.9/2)
  });
});

// ── 레벨 (XP 파생 — FR-T5) ───────────────────────────────────────

describe('deriveLevel', () => {
  it('기본 커브 [0,100,300,700,1500] — 레벨 경계', () => {
    expect(deriveLevel(0).level).toBe(1);
    expect(deriveLevel(0).name).toBe('Beginner');
    expect(deriveLevel(99).level).toBe(1);
    expect(deriveLevel(100).level).toBe(2);
    expect(deriveLevel(100).name).toBe('Intermediate');
    expect(deriveLevel(300).level).toBe(3);
    expect(deriveLevel(700).level).toBe(4);
    expect(deriveLevel(1500).level).toBe(5);
    expect(deriveLevel(1500).name).toBe('Master');
  });

  it('최대 레벨 — nextXp null, 진행률 100', () => {
    const r = deriveLevel(2000);
    expect(r.level).toBe(5);
    expect(r.nextXp).toBeNull();
    expect(r.progressPercent).toBe(100);
  });

  it('중간 레벨 — 진행률 계산', () => {
    // 200 XP: 레벨 2 (100-300), 진행률 = (200-100)/(300-100) = 50%
    const r = deriveLevel(200);
    expect(r.level).toBe(2);
    expect(r.fromXp).toBe(100);
    expect(r.nextXp).toBe(300);
    expect(r.progressPercent).toBe(50);
  });

  it('음수 XP → 0 취급, 레벨 1', () => {
    expect(deriveLevel(-50).level).toBe(1);
    expect(deriveLevel(-50).fromXp).toBe(0);
  });

  it('비유한 XP → 0 취급', () => {
    expect(deriveLevel(Number.NaN).level).toBe(1);
  });

  it('커브 오버라이드 — 3단 커브', () => {
    const r = deriveLevel(50, { levelThresholds: [0, 50, 200] });
    expect(r.level).toBe(2);
    expect(r.name).toBe('Intermediate');
    expect(r.nextXp).toBe(200);
  });

  it('정렬되지 않은 커브 → 기본 커브 폴백', () => {
    const r = deriveLevel(150, { levelThresholds: [300, 0, 100] });
    // 기본 커브 [0,100,300,700,1500]에서 150 → 레벨 2
    expect(r.level).toBe(2);
    expect(r.fromXp).toBe(DEFAULT_LEVEL_THRESHOLDS[1]);
  });

  it('빈 커브 → 기본 커브', () => {
    expect(deriveLevel(0, { levelThresholds: [] }).level).toBe(1);
  });
});

// ── 배지 (FR-T5 — 순수 평가) ─────────────────────────────────────

describe('evaluateBadges', () => {
  it('xp_milestone — 임계값 도달 시 후보', () => {
    const catalog = [badge({ id: 'b1', criteria: { type: 'xp_milestone', xp: 300 } })];
    const result = evaluateBadges(STATE, catalog);
    expect(result).toHaveLength(1);
    expect(result[0]!.badgeId).toBe('b1');
    expect(result[0]!.reason).toContain('350');
  });

  it('xp_milestone — 임계값 미달 시 후보 아님', () => {
    const catalog = [badge({ id: 'b1', criteria: { type: 'xp_milestone', xp: 500 } })];
    expect(evaluateBadges(STATE, catalog)).toEqual([]);
  });

  it('path_completed — 전체 솔브 경로만 충족', () => {
    const catalog = [
      badge({ id: 'b1', criteria: { type: 'path_completed', pathSlug: 'web-basics' } }),
      badge({ id: 'b2', criteria: { type: 'path_completed', pathSlug: 'pwn-101' } }),
    ];
    const result = evaluateBadges(STATE, catalog);
    expect(result.map((r) => r.badgeId)).toEqual(['b1']);
  });

  it('challenge_category — 카테고리 카운트 기준', () => {
    const catalog = [
      badge({ id: 'b1', criteria: { type: 'challenge_category', category: 'web', count: 5 } }),
      badge({ id: 'b2', criteria: { type: 'challenge_category', category: 'crypto' } }),
    ];
    const result = evaluateBadges(STATE, catalog);
    expect(result.map((r) => r.badgeId)).toEqual(['b1']);
  });

  it('streak — 연속 일수 기준', () => {
    const catalog = [badge({ id: 'b1', criteria: { type: 'streak', days: 3 } })];
    expect(evaluateBadges(STATE, catalog)).toHaveLength(1);
    const catalog2 = [badge({ id: 'b1', criteria: { type: 'streak', days: 10 } })];
    expect(evaluateBadges(STATE, catalog2)).toEqual([]);
  });

  it('manual — 자동 부여 안 함', () => {
    const catalog = [badge({ id: 'b1', criteria: { type: 'manual' } })];
    expect(evaluateBadges(STATE, catalog)).toEqual([]);
  });

  it('결정성 — 같은 입력 → 같은 후보 (리플레이 안전)', () => {
    const catalog = [
      badge({ id: 'b1', criteria: { type: 'xp_milestone', xp: 300 } }),
      badge({ id: 'b2', criteria: { type: 'path_completed', pathSlug: 'web-basics' } }),
    ];
    expect(evaluateBadges(STATE, catalog)).toEqual(evaluateBadges(STATE, catalog));
  });
});

describe('filterNewBadges', () => {
  const candidates: BadgeAwardCandidate[] = [
    { badgeId: 'b1', slug: 'one', name: 'One', reason: 'r' },
    { badgeId: 'b2', slug: 'two', name: 'Two', reason: 'r' },
    { badgeId: 'b1', slug: 'one', name: 'One', reason: 'r' }, // 중복 후보
  ];

  it('이미 획득한 배지 제외 + 후보 중복 제거 (멱등 부여 보장)', () => {
    const result = filterNewBadges(candidates, ['b2']);
    expect(result.map((c) => c.badgeId)).toEqual(['b1']);
  });

  it('빈 획득 목록 → 전체 후보 (중복 제거)', () => {
    const result = filterNewBadges(candidates, []);
    expect(result.map((c) => c.badgeId)).toEqual(['b1', 'b2']);
  });
});

// ── 정답 공개 게이팅 (FR-T3) ─────────────────────────────────────

describe('evaluateSolutionReveal', () => {
  it('after_solve — 솔브 이상이면 공개', () => {
    expect(
      evaluateSolutionReveal({ policy: { type: 'after_solve' }, status: 'solved', attempts: 0 }),
    ).toEqual({ revealed: true, reason: 'solved' });
    expect(
      evaluateSolutionReveal({ policy: { type: 'after_solve' }, status: 'not_started', attempts: 0 }),
    ).toEqual({ revealed: false, reason: 'status not_started < solved' });
  });

  it('after_attempts — 시도 횟수 임계값', () => {
    const policy = { type: 'after_attempts' as const, threshold: 3 };
    expect(
      evaluateSolutionReveal({ policy, status: 'in_progress', attempts: 3 }),
    ).toEqual({ revealed: true, reason: 'attempts 3 >= 3' });
    expect(
      evaluateSolutionReveal({ policy, status: 'in_progress', attempts: 2 }),
    ).toEqual({ revealed: false, reason: 'attempts 2 < 3' });
  });

  it('time — 시점 도달 (주입 시계)', () => {
    const policy = { type: 'time' as const, at: '2026-06-01T00:00:00Z' };
    expect(
      evaluateSolutionReveal({
        policy,
        status: 'in_progress',
        attempts: 0,
        now: new Date('2026-06-01T00:00:01Z'),
      }),
    ).toEqual({ revealed: true, reason: 'time reached' });
    expect(
      evaluateSolutionReveal({
        policy,
        status: 'in_progress',
        attempts: 0,
        now: new Date('2026-05-01T00:00:00Z'),
      }),
    ).toEqual({ revealed: false, reason: 'time not reached' });
  });

  it('time — 유효하지 않은 정책 시각 → 미공개', () => {
    expect(
      evaluateSolutionReveal({
        policy: { type: 'time', at: 'not-a-date' },
        status: 'solved',
        attempts: 0,
      }),
    ).toEqual({ revealed: false, reason: 'invalid policy time' });
  });

  it('manual — 자동 공개 안 함', () => {
    expect(
      evaluateSolutionReveal({ policy: { type: 'manual' }, status: 'solved', attempts: 0 }),
    ).toEqual({ revealed: false, reason: 'manual reveal required' });
  });
});

// ── 진행률 상태 머신 ─────────────────────────────────────────────

describe('nextProgressStatus', () => {
  it('attempt — not_started만 in_progress 전이', () => {
    expect(nextProgressStatus('not_started', 'attempt')).toBe('in_progress');
    expect(nextProgressStatus('in_progress', 'attempt')).toBe('in_progress');
    expect(nextProgressStatus('solved', 'attempt')).toBe('solved');
  });

  it('solve — revealed는 유지 (상위 상태 보존)', () => {
    expect(nextProgressStatus('not_started', 'solve')).toBe('solved');
    expect(nextProgressStatus('in_progress', 'solve')).toBe('solved');
    expect(nextProgressStatus('solved', 'solve')).toBe('solved');
    expect(nextProgressStatus('revealed', 'solve')).toBe('revealed');
  });

  it('reveal — 항상 revealed', () => {
    expect(nextProgressStatus('not_started', 'reveal')).toBe('revealed');
    expect(nextProgressStatus('revealed', 'reveal')).toBe('revealed');
  });
});

// ── 진행 내보내기 serializer (FR-T4) ─────────────────────────────

describe('serializeTrainingProgressCsv', () => {
  const rows = [
    {
      user: 'alice',
      path: 'web-basics',
      challenge: 'simple-xss',
      status: 'solved' as const,
      attempts: 2,
      xp: 100,
      revealedAt: null,
    },
    {
      user: 'bob, jr',
      path: 'pwn-101',
      challenge: 'retro "stack"',
      status: 'in_progress' as const,
      attempts: 1,
      xp: 0,
      revealedAt: '2026-01-02T03:04:05.000Z',
    },
  ];

  it('헤더 + 행 — 지정 컬럼 순서', () => {
    const csv = serializeTrainingProgressCsv(rows);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('user,path,challenge,status,attempts,xp,revealed_at');
    expect(lines[1]).toBe('alice,web-basics,simple-xss,solved,2,100,');
  });

  it('쉼표/따옴표 포함 필드 이스케이프', () => {
    const csv = serializeTrainingProgressCsv(rows);
    expect(csv).toContain('"bob, jr"');
    expect(csv).toContain('"retro ""stack"""');
  });

  it('수식 주입 중화 — 수식 시작 문자(= + - @ 및 선행 제어문자)는 선행작음표로 중화 (보안 리뷰 M-3)', () => {
    // 행별로 직렬화해 첫 필드(user)의 중화 형태를 검증한다
    // (개행 포함 필드는 따옴표로 감싸 물리 행이 여러 개가 될 수 있어
    //  전체 CSV 라인 분기 대신 행 단위 검증을 사용한다).
    const cases: Array<[string, string]> = [
      ['=1+1', "'=1+1"],
      ['+CMD|calc', "'+CMD|calc"],
      ['-2+3', "'-2+3"],
      ['@SUM(A1:A9)', "'@SUM(A1:A9)"],
      ['\t=HYPERLINK()', "'\t=HYPERLINK()"],
      // 개행 시작 필드는 중화 후 따옴표 이스케이프 대상이 된다
      ['\n=EVIL', '"\'\n=EVIL"'],
    ];
    for (const [user, expected] of cases) {
      const rowCsv = serializeTrainingProgressCsv([
        { user, path: 'p', challenge: 'c', status: 'solved', attempts: 1, xp: 10, revealedAt: null },
      ]);
      expect(rowCsv).toContain(expected);
    }
  });

  it('수식 주입 중화 — 선행 공백 + 수식 시작 문자도 중화 (보안 라운드2 R2-F2)', () => {
    // 선행 공백이 있는 수식 값(" =SUM(A1)" 등)도 스프레드시트에서 수식으로
    // 해석될 수 있어 중화 대상 — \s* 확장으로 커버된다.
    const cases: Array<[string, string]> = [
      [' =cmd', "' =cmd"],
      ['  +cmd', "'  +cmd"],
      ['@summary', "'@summary"],
      ['-=1', "'-=1"],
      [' \t=CMD()', "' \t=CMD()"],
    ];
    for (const [user, expected] of cases) {
      const rowCsv = serializeTrainingProgressCsv([
        { user, path: 'p', challenge: 'c', status: 'solved', attempts: 1, xp: 10, revealedAt: null },
      ]);
      expect(rowCsv).toContain(expected);
    }
  });

  it('수식 시작 문자가 아닌 일반 필드는 중화되지 않는다 (과잉 중화 방지)', () => {
    const csv = serializeTrainingProgressCsv([
      { user: 'alice', path: 'web-basics', challenge: 'simple-xss', status: 'solved' as const, attempts: 2, xp: 100, revealedAt: null },
    ]);
    expect(csv).toContain('alice,web-basics,simple-xss,solved,2,100,');
    expect(csv).not.toContain("'alice");
  });

  it('빈 행 → 헤더만', () => {
    expect(serializeTrainingProgressCsv([])).toBe(
      'user,path,challenge,status,attempts,xp,revealed_at\n',
    );
  });
});

describe('serializeTrainingProgressJson', () => {
  it('스키마 버전 + 행/배지/레벨 구조', () => {
    const json = serializeTrainingProgressJson({
      rows: [
        {
          user: 'alice',
          path: 'web-basics',
          challenge: 'simple-xss',
          status: 'solved',
          attempts: 2,
          xp: 100,
          revealedAt: null,
          level: deriveLevel(100),
        },
      ],
      badges: [{ userId: 'u1', badgeSlug: 'first-solve', earnedAt: '2026-01-01T00:00:00Z' }],
      levels: [{ userId: 'u1', level: deriveLevel(100) }],
    });
    const parsed = JSON.parse(json);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0].level.level).toBe(2);
    expect(parsed.badges[0].badgeSlug).toBe('first-solve');
    expect(parsed.levels[0].userId).toBe('u1');
    expect(typeof parsed.exportedAt).toBe('string');
  });
});

// ── 학습 경로 zod 스키마 (FR-T3) ─────────────────────────────────

describe('trainingPathSchema', () => {
  const validPath = {
    slug: 'web-basics',
    name: 'Web Basics',
    difficulty: 'beginner',
    challenges: [
      {
        challengeId: '55555555-5555-4555-8555-555555555555',
        order: 1,
        solutionReveal: { type: 'after_solve' },
      },
    ],
  };

  it('유효한 경로 통과', () => {
    expect(trainingPathSchema.safeParse(validPath).success).toBe(true);
  });

  it('5단 난이도 모두 허용', () => {
    for (const difficulty of [
      'beginner',
      'intermediate',
      'advanced',
      'expert',
      'master',
    ]) {
      expect(
        trainingPathSchema.safeParse({ ...validPath, difficulty }).success,
      ).toBe(true);
    }
  });

  it('알 수 없는 난이도 거부', () => {
    expect(
      trainingPathSchema.safeParse({ ...validPath, difficulty: 'impossible' }).success,
    ).toBe(false);
  });

  it('알 수 없는 공개 정책 거부', () => {
    expect(
      trainingPathSchema.safeParse({
        ...validPath,
        challenges: [
          {
            challengeId: '55555555-5555-4555-8555-555555555555',
            order: 1,
            solutionReveal: { type: 'telepathy' },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('대문자 slug 거부', () => {
    expect(
      trainingPathSchema.safeParse({ ...validPath, slug: 'WebBasics' }).success,
    ).toBe(false);
  });
});