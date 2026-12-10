/**
 * Training/education 네이티브 로직 엔진 (순수 함수 — DB/부수효과 없음, FR-T1..T5).
 *
 * 이 모듈은 학습 경로/진행률/XP/배지/진행 내보내기의 순수 계산을 담당한다.
 * 영속화(training_progress/badges/user_badges 행)는 호출자(API 계층)의
 * 책임이며, 여기서는 결정적 순수 함수만 제공한다 (engines/cyberRange.ts,
 * engines/attackdefense.ts와 동일한 패턴).
 *
 * 설계 근거 (docs/05-m5-plan.md §3.2):
 * - XP는 감쇠 없음(FR-T5): 단조 증가, 힌트 비용이 XP를 감소시키지 않음.
 * - solve XP 기본 = challenge.points, reveal XP 기본 = points의 50%.
 * - 레벨은 총 XP에서 파생(저장 안 함) — 5단 커브(FR-T5 티어와 정합).
 * - 배지 평가는 순수: 후보 반환, 부여 멱등성은 user_badges의
 *   unique(user_id, badge_id)가 확보한다.
 */
import { z } from 'zod';
import type {
  BadgeDefinitionView,
  SolutionRevealPolicy,
  TrainingDifficulty,
  TrainingPath,
  TrainingProgressStatus,
} from '../api/m5-types.js';

// ─────────────────────────────────────────────
// 상수 + 설정 (§3.2.5)
// ─────────────────────────────────────────────

/** 5단 난이도 티어 (FR-T5) */
export const TRAINING_DIFFICULTIES: readonly TrainingDifficulty[] = [
  'beginner',
  'intermediate',
  'advanced',
  'expert',
  'master',
] as const;

/** 레벨 이름 — 커브 인덱스와 1:1 (FR-T5/FR-T1 입문·중급·고급 커버) */
export const TRAINING_LEVEL_NAMES = [
  'Beginner',
  'Intermediate',
  'Advanced',
  'Expert',
  'Master',
] as const;

/** 기본 XP 레벨 커브 — 각 레벨의 하한 총 XP (FR-T5, §3.2.3) */
export const DEFAULT_LEVEL_THRESHOLDS: readonly number[] = [
  0, 100, 300, 700, 1500,
] as const;

/** 이벤트 설정 training 섹션 기본값 (§3.2.5) */
export const DEFAULT_TRAINING_CONFIG = {
  hintPolicy: 'free' as const,
  excludeFromAggregate: true,
};

/** 정답 공개 게이팅 스키마 (FR-T3) */
export const solutionRevealPolicySchema: z.ZodType<SolutionRevealPolicy> = z.discriminatedUnion(
  'type',
  [
    z.object({ type: z.literal('after_solve') }),
    z.object({ type: z.literal('after_attempts'), threshold: z.number().int().min(1).max(1000) }),
    z.object({ type: z.literal('time'), at: z.string().datetime() }),
    z.object({ type: z.literal('manual') }),
  ],
);

/** 학습 경로 스키마 (FR-T3) — events.config.training.paths 원소 */
export const trainingPathSchema: z.ZodType<TrainingPath> = z.object({
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'slug must be lowercase alphanumeric with dashes'),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullish(),
  difficulty: z.enum([
    'beginner',
    'intermediate',
    'advanced',
    'expert',
    'master',
  ]),
  challenges: z
    .array(
      z.object({
        challengeId: z.string().uuid(),
        order: z.number().int().min(1).max(1000),
        solutionReveal: solutionRevealPolicySchema,
      }),
    )
    .max(200),
  xpPolicy: z
    .object({
      solveXp: z.number().int().min(0).max(100000),
      revealXp: z.number().int().min(0).max(100000),
    })
    .optional(),
});

// ─────────────────────────────────────────────
// XP (FR-T5 — 감쇠 없음)
// ─────────────────────────────────────────────

/**
 * 문제 해결 1건에 대한 XP — 경로 xpPolicy 오버라이드 또는 challenge.points
 * (FR-T5: 감쇠 없음, 단조 지급). 비유한 challengePoints는 0.
 * XP는 단조 게이지이므로 오버라이드/기본값 모두 0 미만으로 클램프한다.
 */
export function solveXpForPath(
  challengePoints: number,
  path?: Pick<TrainingPath, 'xpPolicy'>,
): number {
  if (path?.xpPolicy && Number.isFinite(path.xpPolicy.solveXp)) {
    return Math.max(0, Math.floor(path.xpPolicy.solveXp));
  }
  return Number.isFinite(challengePoints) ? Math.max(0, Math.floor(challengePoints)) : 0;
}

/**
 * 정답 공개 1건에 대한 XP — 경로 xpPolicy 오버라이드 또는 문제 점수의 50%
 * (§3.2.3 기본값). 비유한 challengePoints는 0. XP는 0 미만으로 클램프한다.
 */
export function revealXpForPath(
  challengePoints: number,
  path?: Pick<TrainingPath, 'xpPolicy'>,
): number {
  if (path?.xpPolicy && Number.isFinite(path.xpPolicy.revealXp)) {
    return Math.max(0, Math.floor(path.xpPolicy.revealXp));
  }
  return Number.isFinite(challengePoints)
    ? Math.max(0, Math.floor(challengePoints / 2))
    : 0;
}

// ─────────────────────────────────────────────
// 레벨 (XP 파생 — FR-T5)
// ─────────────────────────────────────────────

/** deriveLevel 반환 — 레벨 + 다음 레벨까지 진행률 */
export interface LevelResult {
  level: number;
  name: (typeof TRAINING_LEVEL_NAMES)[number];
  fromXp: number;
  nextXp: number | null;
  progressPercent: number;
}

/**
 * 총 XP에서 레벨을 파생한다 (FR-T5 — 레벨은 저장하지 않는다).
 *
 * 규칙: 커브(레벨별 하한 XP, 오름차순)에서 총 XP가 속한 구간의 마지막
 * 인덱스가 레벨. 레벨 수 = 커브 길이(기본 5 — Beginner..Master).
 * 진행률 = (xp - fromXp) / (nextXp - fromXp) × 100, 최대 레벨이면 100.
 * 진행률은 [0, 100]으로 클램프한다 — 커브가 0이 아닌 값에서 시작하거나
 * xp가 첫 임계값 미만인 커스텀 커브에서도 음수 진행률을 내지 않는다.
 *
 * 방어: 커브가 오름차순이 아니거나 비어있으면 기본 커브를 사용한다.
 * 비유한 총 XP는 0으로 취급. 커브 길이가 레벨 이름 수와 다르면 마지막
 * 이름을 반복해 이름을 부여한다 (커브 확장 허용).
 */
export function deriveLevel(
  totalXp: number,
  curve?: { levelThresholds?: number[] },
): LevelResult {
  const given = curve?.levelThresholds;
  let thresholds: number[];
  if (
    !Array.isArray(given) ||
    given.length === 0 ||
    !given.every((t) => Number.isFinite(t))
  ) {
    thresholds = [...DEFAULT_LEVEL_THRESHOLDS];
  } else if (
    // 오름차순(비감소) 검증 — 정렬되지 않은 커브는 기본 커브로 폴백
    !given.every((t, i) => i === 0 || given[i - 1]! <= t)
  ) {
    thresholds = [...DEFAULT_LEVEL_THRESHOLDS];
  } else {
    thresholds = given;
  }
  const xp = Number.isFinite(totalXp) ? Math.max(0, Math.floor(totalXp)) : 0;

  let levelIndex = 0;
  for (let i = 0; i < thresholds.length; i++) {
    if (xp >= thresholds[i]!) levelIndex = i;
  }
  const level = levelIndex + 1;
  const fromXp = thresholds[levelIndex]!;
  const nextXp = levelIndex + 1 < thresholds.length ? thresholds[levelIndex + 1]! : null;
  const name =
    TRAINING_LEVEL_NAMES[levelIndex] ??
    TRAINING_LEVEL_NAMES[TRAINING_LEVEL_NAMES.length - 1]!;
  const progressPercent =
    nextXp === null
      ? 100
      : nextXp === fromXp
        ? 100
        : Math.max(
            0,
            Math.min(
              100,
              Math.floor(((xp - fromXp) / (nextXp - fromXp)) * 100),
            ),
          );
  return { level, name, fromXp, nextXp, progressPercent };
}

// ─────────────────────────────────────────────
// 배지 (FR-T5 — 순수 평가, 멱등성은 user_badges가 확보)
// ─────────────────────────────────────────────

/** 배지 기준 타입 (badges.criteria JSONB의 type 필드) */
export type BadgeCriterionType =
  | 'xp_milestone'
  | 'path_completed'
  | 'challenge_category'
  | 'streak'
  | 'manual';

/** 배지 평가 입력 — 사용자 학습 상태의 순수 요약 */
export interface UserTrainingState {
  /** 전 경로 xpAwarded 합 (사용자 스코프) */
  totalXp: number;
  /** 경로별 진행 — path_completed/criterion 평가에 사용 */
  paths: Array<{
    pathSlug: string;
    solvedCount: number;
    totalChallenges: number;
  }>;
  /** 카테고리별 푼 문제 수 (challenge_category 기준 평가) */
  categoriesSolved: Record<string, number>;
  /** 연속 학습 일수 (streak 기준 평가, 선택) */
  streakDays?: number;
}

/** evaluateBadges 반환 — 부여 후보 (이미 획득 여부는 호출자가 필터) */
export interface BadgeAwardCandidate {
  badgeId: string;
  slug: string;
  name: string;
  /** 기준 충족 근거 (감사/표시용) */
  reason: string;
}

/**
 * 배지 기준을 사용자 학습 상태에 평가해 부여 후보를 반환한다 (FR-T5).
 *
 * 기준 타입별 규칙:
 * - xp_milestone: {xp} 이상 도달 — totalXp >= criteria.xp.
 * - path_completed: {pathSlug} 경로의 모든 문제 솔브 — solvedCount >=
 *   totalChallenges > 0.
 * - challenge_category: {category, count?} — 해당 카테고리 문제 수 >=
 *   (count 기본 1).
 * - streak: {days} 이상 연속 학습 — streakDays >= criteria.days.
 * - manual: 자동 부여 안 함 (조직자 수동 — 빈 결과).
 *
 * 순수 함수: 같은 입력 → 같은 후보 목록 (결정적). 멱등 부여는 호출자가
 * user_badges unique(user_id, badge_id)로 확보한다 (filterNewBadges 사용).
 */
export function evaluateBadges(
  state: UserTrainingState,
  catalog: BadgeDefinitionView[],
): BadgeAwardCandidate[] {
  const candidates: BadgeAwardCandidate[] = [];
  for (const badge of catalog) {
    const criteria = (badge.criteria ?? {}) as Record<string, unknown>;
    const type = criteria.type as BadgeCriterionType | undefined;
    let matched = false;
    let reason = '';
    switch (type) {
      case 'xp_milestone': {
        const threshold = Number.isFinite(criteria.xp as number)
          ? (criteria.xp as number)
          : NaN;
        matched = Number.isFinite(threshold) && state.totalXp >= threshold;
        reason = `totalXp ${state.totalXp} >= ${threshold}`;
        break;
      }
      case 'path_completed': {
        const pathSlug = typeof criteria.pathSlug === 'string' ? criteria.pathSlug : '';
        const p = state.paths.find((x) => x.pathSlug === pathSlug);
        matched = !!p && p.totalChallenges > 0 && p.solvedCount >= p.totalChallenges;
        reason = matched
          ? `path ${pathSlug} completed (${p!.solvedCount}/${p!.totalChallenges})`
          : `path ${pathSlug} not complete`;
        break;
      }
      case 'challenge_category': {
        const category =
          typeof criteria.category === 'string' ? criteria.category : '';
        const count = Number.isFinite(criteria.count as number)
          ? (criteria.count as number)
          : 1;
        const solved = state.categoriesSolved[category] ?? 0;
        matched = solved >= count;
        reason = `category ${category}: ${solved} >= ${count}`;
        break;
      }
      case 'streak': {
        const days = Number.isFinite(criteria.days as number)
          ? (criteria.days as number)
          : NaN;
        matched =
          Number.isFinite(days) &&
          typeof state.streakDays === 'number' &&
          state.streakDays >= days;
        reason = `streak ${state.streakDays ?? 0} >= ${days}`;
        break;
      }
      case 'manual':
        // 수동 부여 — 자동 평가 대상 아님
        break;
      default:
        break;
    }
    if (matched) {
      candidates.push({ badgeId: badge.id, slug: badge.slug, name: badge.name, reason });
    }
  }
  return candidates;
}

/**
 * 부여 후보 중 새로 획득할 배지만 필터한다 (멱등 부여 보장 — 이미 획득한
 * 배지는 후보에서 제외). 순수 함수.
 */
export function filterNewBadges(
  candidates: BadgeAwardCandidate[],
  earnedBadgeIds: Iterable<string>,
): BadgeAwardCandidate[] {
  const earned = new Set(earnedBadgeIds);
  const seen = new Set<string>();
  return candidates.filter((c) => {
    if (earned.has(c.badgeId) || seen.has(c.badgeId)) return false;
    seen.add(c.badgeId);
    return true;
  });
}

// ─────────────────────────────────────────────
// 정답 공개 게이팅 (FR-T3/§3.2.3)
// ─────────────────────────────────────────────

/** evaluateSolutionReveal 입력 */
export interface SolutionRevealInput {
  policy: SolutionRevealPolicy;
  /** 진행률 행의 현재 상태 */
  status: TrainingProgressStatus;
  attempts: number;
  /** 정책 'time'용 현재 시각 (ISO) — 미지정 시 현재 시각 사용 */
  now?: Date;
}

/**
 * 정답 공개 가능 여부 판정 (순수).
 *
 * - after_solve: status가 'solved' 이상이면 공개.
 * - after_attempts: 시도 횟수가 threshold 이상이면 공개.
 * - time: 현재 시각이 정책의 at(ISO) 이상이면 공개.
 * - manual: 공개 불가 (조직자 수동 — 호출자가 별도 처리).
 */
export function evaluateSolutionReveal(input: SolutionRevealInput): {
  revealed: boolean;
  reason: string;
} {
  const { policy } = input;
  switch (policy.type) {
    case 'after_solve':
      return input.status === 'solved' || input.status === 'revealed'
        ? { revealed: true, reason: 'solved' }
        : { revealed: false, reason: `status ${input.status} < solved` };
    case 'after_attempts':
      return input.attempts >= policy.threshold
        ? { revealed: true, reason: `attempts ${input.attempts} >= ${policy.threshold}` }
        : { revealed: false, reason: `attempts ${input.attempts} < ${policy.threshold}` };
    case 'time': {
      const at = new Date(policy.at);
      const now = input.now ?? new Date();
      if (Number.isNaN(at.getTime())) {
        return { revealed: false, reason: 'invalid policy time' };
      }
      return now.getTime() >= at.getTime()
        ? { revealed: true, reason: 'time reached' }
        : { revealed: false, reason: 'time not reached' };
    }
    case 'manual':
      return { revealed: false, reason: 'manual reveal required' };
    default:
      return { revealed: false, reason: 'unknown policy type' };
  }
}

/**
 * 진행률 상태 전이 (순수) — API 계층의 advance 엔드포인트가 사용.
 *
 * 이벤트:
 * - 'attempt': not_started → in_progress (그 외 유지)
 * - 'solved': 임의 상태에서 'solved' (이미 'revealed'면 유지 — 공개는 상위 상태)
 * - 'reveal': 'solved' 이상일 때 'revealed' (미솔브 상태에서도 허용 —
 *   정책 게이트는 호출자가 evaluateSolutionReveal로 판정)
 */
export function nextProgressStatus(
  current: TrainingProgressStatus,
  event: 'attempt' | 'solve' | 'reveal',
): TrainingProgressStatus {
  switch (event) {
    case 'attempt':
      return current === 'not_started' ? 'in_progress' : current;
    case 'solve':
      return current === 'revealed' ? 'revealed' : 'solved';
    case 'reveal':
      return 'revealed';
    default:
      return current;
  }
}

// ─────────────────────────────────────────────
// 진행 내보내기 (FR-T4 — CSV/JSON serializer)
// ─────────────────────────────────────────────

/** CSV 직렬화 입력 행 */
export interface TrainingExportRow {
  user: string;
  path: string;
  challenge: string;
  status: TrainingProgressStatus;
  attempts: number;
  xp: number;
  revealedAt: string | null;
}

/**
 * 수식(formula) 시작 문자 — 스프레드시트에서 수식으로 해석될 수 있어
 * CSV 필드 중화 대상 (보안 리뷰 M-3 / OWASP CSV injection 권고):
 * `=`(수식), `+`(양음수), `-`(음수), `@`(함수 참조) 및 선행 제어문자
 * 탭(\t)/CR(\r)/LF(\n).
 *
 * 선행 공백 허용 (보안 라운드2 F2): `" =SUM(A1)"`처럼 공백/제어문자가
 * 수식 문자 앞에 오는 값도 중화 대상이다 — `\s`는 탭/CR/LF를 포함하므로
 * 제어문자 케이스도 동일 패턴으로 커버된다.
 */
const CSV_FORMULA_LEADING = /^\s*[=+\-@\t\r\n]/;

/**
 * CSV 필드 이스케이프 (쉼표/따옴표/개행 포함 시 따옴표로 감쌈).
 * 보안 리뷰 M-3: 수식 시작 문자로 시작하는 값은 선행작음표(')로 중화한다
 * — 스프레드시트가 `=1+1`, `+CMD|...`, `-2+3`, `@SUM(...)` 같은 값을 수식이
 * 아닌 텍스트로 취급하게 한다. 중화 후 기존 따옴표-이스케이프 로직을 적용한다
 * (순수 함수 — ADR-004, 상태 없음).
 */
function csvField(value: string | number | null): string {
  let s = value === null ? '' : String(value);
  if (CSV_FORMULA_LEADING.test(s)) {
    s = `'${s}`;
  }
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * 진행률 CSV 직렬화 (FR-T4) — 신규 의존성 없음, 손으로 작성한 serializer.
 * 컬럼: user, path, challenge, status, attempts, xp, revealed_at (§3.2.4).
 */
export function serializeTrainingProgressCsv(rows: TrainingExportRow[]): string {
  const header = 'user,path,challenge,status,attempts,xp,revealed_at';
  const lines = rows.map(
    (r) =>
      [
        csvField(r.user),
        csvField(r.path),
        csvField(r.challenge),
        csvField(r.status),
        csvField(r.attempts),
        csvField(r.xp),
        csvField(r.revealedAt),
      ].join(','),
  );
  return [header, ...lines].join('\n') + '\n';
}

/** JSON 내보내기 스키마 버전 (원시 행 + 배지 + 레벨) */
export const TRAINING_EXPORT_SCHEMA_VERSION = 1;

/** JSON 내보내기 입력 */
export interface TrainingExportJsonInput {
  rows: Array<TrainingExportRow & { level?: LevelResult }>;
  badges: Array<{ userId: string; badgeSlug: string; earnedAt: string }>;
  /** 사용자별 레벨 (선택 — 미지정 시 행의 level 필드 사용) */
  levels?: Array<{ userId: string; level: LevelResult }>;
  /**
   * 내보내기 시각 ISO (선택). 미지정 시 현재 시각 사용 — 같은 입력에서
   * 결정적 출력을 원하면 호출자가 고정 시각을 주입한다 (순수성 테스트 가능).
   */
  exportedAt?: string;
}

/**
 * 진행률 JSON 직렬화 (FR-T4) — 원시 진행률 행 + 배지 부여 + 레벨.
 * exportedAt 미지정 시 현재 시각을 사용한다 (단, 주입 가능 — 결정적 출력).
 */
export function serializeTrainingProgressJson(input: TrainingExportJsonInput): string {
  return JSON.stringify(
    {
      schemaVersion: TRAINING_EXPORT_SCHEMA_VERSION,
      exportedAt: input.exportedAt ?? new Date().toISOString(),
      rows: input.rows.map((r) => ({
        user: r.user,
        path: r.path,
        challenge: r.challenge,
        status: r.status,
        attempts: r.attempts,
        xp: r.xp,
        revealedAt: r.revealedAt,
        level: r.level ?? null,
      })),
      badges: input.badges,
      levels: input.levels ?? [],
    },
    null,
    2,
  );
}