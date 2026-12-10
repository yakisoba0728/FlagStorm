/**
 * 하이브리드 페이즈 API (M4 T5/T7 — docs/04-m4-plan.md §5.1/§5.3).
 *
 * 라우트 (prefix `/api`, 이벤트 스코프):
 * - GET  /events/:slug/phases                          페이즈 목록 (공개 읽기 — status 포함, 관전 모드)
 * - PUT  /events/:slug/phases                          페이즈 목록 교체 (draft/published 게이트, §3.2 검증)
 * - POST /events/:slug/phases/:phaseId/transition      수동 전이 (FR-H3) — 멱등: 허용 전이만 200, 중복은 409
 * - GET  /events/:slug/phases/:phaseId/snapshots       불변 페이즈 결과 (FR-H6)
 * - GET  /events/:slug/phases/:phaseId/leaderboard     페이즈별 리더보드 (M4 §5.3 — 시간 창 폴드)
 *
 * 전이 시맨틱 (상태 머신 M4 §3.1):
 *   upcoming ──start──> active ──complete──> completed
 *      │                  │
 *      └──skip──> skipped <──skip──┘        skipped ──start──> active (재개)
 *
 * 전이 부수효과 (performPhaseTransition — API와 스케줄러 워커가 공유):
 * - start:   공지 자동 생성(FR-H3) + phase_started 규칙 발동(§3.5.5) +
 *            config.startBonus → PHASE_BONUS 원장 이벤트(팀당 1회, 멱등 키 결정적)
 * - complete: 시간 창 [startedAt, endedAt] 원장 폴드 → 불변 스냅샷 기록(FR-H6) +
 *            종료 공지 + autoAdvance(events.config.hybrid, 기본 true)면 다음 페이즈 자동 시작
 * - skip:    상태만 전환 (스냅샷/공지/규칙 없음 — 문서화된 결정)
 *
 * 감사 로그: action='phase.transition' (before/after status), actor는 사용자 또는
 * 시스템(스케줄러 워커). 목록 교체는 action='phase.list_replaced'.
 */
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type {
  Announcement,
  EventConfig,
  LeaderboardEntry,
  LeaderboardResponse,
  Phase,
  PhaseConfig,
  PhaseMode,
  PhaseSnapshot,
  PhaseStatus,
  PhaseTransitionAction,
  PhaseTransitionResponse,
  ScoringEvent,
  ScoringRule,
} from '@flagstorm/shared';
import type {
  RuleEvaluationResult,
  RuleTriggerContext,
} from '../engines/types.js';
import type { PhaseLeaderboardExtras } from '../realtime/leaderboard.js';
import { phaseConfigSchema } from '@flagstorm/shared';
import {
  announcements,
  auditLog,
  events as eventsTable,
  phaseSnapshots,
  phases,
  scoringEvents,
  submissions as submissionsTable,
  teams as teamsTable,
  type EventRow,
  type PhaseRow,
  type PhaseSnapshotRow,
} from '../db/schema.js';
import type { AppDeps, AppOptions } from '../app.js';
import type { Db } from '../db/client.js';
import type { ScoringEventDraft } from '../ledger/types.js';
import type { RealtimePublisher } from '../realtime/types.js';
import {
  computeRank,
  EMPTY_BREAKDOWN,
  scoringTypeToBucket,
} from '../realtime/helpers.js';
import { aggregateLeaderboard, applyQualifierCutoff } from '../engines/hybrid.js';
import {
  assertEventReadable,
  assertEventWriter,
  badRequest,
  findEventBySlug,
  findUserTeamsInEvent,
  persistAndPublishScoringEvents,
} from './helpers.js';
import { requireAuth } from './auth.js';

// ─────────────────────────────────────────────
// Zod 스키마 (M4 §3.2 검증 규칙)
// ─────────────────────────────────────────────

const phaseModeSchema = z.enum(['jeopardy', 'attack_defense', 'koth']);

/** PUT /phases 항목 입력 — phaseConfigSchema는 shared 재사용 (§3.2) */
const phaseInputSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9-]+$/, 'slug must be lowercase alphanumeric with hyphens'),
  name: z.string().min(1).max(200),
  mode: phaseModeSchema,
  order: z.number().int().min(1).max(100).default(1),
  config: phaseConfigSchema.optional(),
  scheduledStartAt: z.string().datetime({ offset: true }).nullable().optional(),
  scheduledEndAt: z.string().datetime({ offset: true }).nullable().optional(),
});

/** PUT /phases 본문 — 페이즈 목록 교체 (1개 이상 필수, hybrid 이벤트 검증) */
const replacePhasesSchema = z.object({
  phases: z.array(phaseInputSchema).min(1),
});

/** POST /phases/:phaseId/transition 본문 (FR-H3) */
const transitionSchema = z.object({
  action: z.enum(['start', 'complete', 'skip']),
});

// ─────────────────────────────────────────────
// 상태 머신 (M4 §3.1)
// ─────────────────────────────────────────────

/** 액션별 허용 원본 상태 — 여기에 없는 (status, action) 쌍은 409 */
export const PHASE_ACTION_FROM_STATUS: Record<
  PhaseTransitionAction,
  readonly PhaseStatus[]
> = {
  start: ['upcoming', 'skipped'],
  complete: ['active'],
  skip: ['upcoming', 'active'],
};

/** 전이 유효성 판정 (API 409 게이트 + 스케줄러 워커 사전 검증이 공유) */
export function isValidPhaseTransition(
  from: PhaseStatus,
  action: PhaseTransitionAction,
): boolean {
  return PHASE_ACTION_FROM_STATUS[action].includes(from);
}

// ─────────────────────────────────────────────
// 매퍼
// ─────────────────────────────────────────────

/** phases 행 → 공유 Phase 엔티티 */
export function mapPhase(row: PhaseRow): Phase {
  return {
    id: row.id,
    eventId: row.eventId,
    slug: row.slug,
    name: row.name,
    mode: row.mode as PhaseMode,
    order: row.order,
    config: (row.config ?? {}) as PhaseConfig,
    status: row.status,
    scheduledStartAt: row.scheduledStartAt ? row.scheduledStartAt.toISOString() : null,
    scheduledEndAt: row.scheduledEndAt ? row.scheduledEndAt.toISOString() : null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** phase_snapshots 행 → 공유 PhaseSnapshot 엔티티 (FR-H6 불변) */
export function mapPhaseSnapshot(row: PhaseSnapshotRow): PhaseSnapshot {
  return {
    id: row.id,
    phaseId: row.phaseId,
    teamId: row.teamId,
    total: row.total,
    breakdown: (row.breakdown ?? {}) as Record<string, number>,
    rank: row.rank,
    advanced: row.advanced,
    phaseMax: row.phaseMax,
    takenAt: row.takenAt.toISOString(),
  };
}

// ─────────────────────────────────────────────
// 페이즈 점수 폴드 (순수 — 시간 창 원장 폴드, M4 §3.4)
// ─────────────────────────────────────────────

/** 폴드 입력: 원장 행에서 점수 계산에 필요한 필드 */
export interface FoldableScoringRow {
  teamId: string | null;
  type: string;
  pointsDelta: number;
  createdAt: Date;
}

/** 팀별 페이즈 점수 폴드 결과 */
export interface PhaseTeamFold {
  teamId: string;
  total: number;
  breakdown: Record<string, number>;
  /** FR-G3 체인: 제출 수 (서브쿼리로 별도 계산 — 여기서는 스코어링 이벤트 수) */
  eventCount: number;
  firstAchievedAt: Date | null;
  firstBloods: number;
}

/**
 * 시간 창 내 원장 이벤트를 팀별 점수로 폴드한다 (순수 함수).
 * 결정성: 같은 입력 행 → 같은 출력 (합산 순서는 부동소수 없음 — 정수 더하기).
 * 버킷 매핑은 리더보드 helpers(scoringTypeToBucket)와 미러링된다 (ADR-004).
 */
export function foldPhaseScores(rows: FoldableScoringRow[]): PhaseTeamFold[] {
  const byTeam = new Map<string, PhaseTeamFold>();
  for (const row of rows) {
    if (!row.teamId) continue; // 팀 없는 이벤트는 총점 집계 제외 (리더보드와 동일)
    let fold = byTeam.get(row.teamId);
    if (!fold) {
      fold = {
        teamId: row.teamId,
        total: 0,
        breakdown: {},
        eventCount: 0,
        firstAchievedAt: null,
        firstBloods: 0,
      };
      byTeam.set(row.teamId, fold);
    }
    fold.total += row.pointsDelta;
    fold.eventCount += 1;
    const bucket = scoringTypeToBucket(row.type, row.pointsDelta) as string;
    fold.breakdown[bucket] = (fold.breakdown[bucket] ?? 0) + row.pointsDelta;
    if (!fold.firstAchievedAt || row.createdAt < fold.firstAchievedAt) {
      fold.firstAchievedAt = row.createdAt;
    }
    if (row.type === 'FIRST_BLOOD') fold.firstBloods += 1;
  }
  // 결정적 출력 순서: teamId 오름차순 (코드포인트 — 입력 행 순서와 무관,
  // 리플레이 동일성 ADR-004). 로케일 무관 비교 (localeCompare 미사용).
  return [...byTeam.values()].sort((a, b) =>
    a.teamId < b.teamId ? -1 : a.teamId > b.teamId ? 1 : 0,
  );
}

// ─────────────────────────────────────────────
// 전이 실행기 (API 라우트 + 스케줄러 워커 공유)
// ─────────────────────────────────────────────

/** 전이 주체 — 사용자 액션 또는 시스템(스케줄러 워커) */
export interface PhaseTransitionActor {
  type: 'user' | 'system';
  id?: string;
  name?: string;
}

/** 전이 실행 결과 (PhaseTransitionResponse의 서버측 확장) */
export interface PhaseTransitionResult extends PhaseTransitionResponse {
  /** autoAdvance로 자동 시작된 다음 페이즈 (없으면 undefined) */
  advancedPhase?: Phase;
}

/** 전이 실패 오류 — code: 404(미발견) / 409(잘못된 전이). 호출 계층이 HTTP 매핑 */
export class PhaseTransitionError extends Error {
  readonly code: 404 | 409;
  constructor(code: 404 | 409, message: string) {
    super(message);
    this.name = 'PhaseTransitionError';
    this.code = code;
  }
}

/** performPhaseTransition이 필요로 하는 의존성 (AppDeps의 부분집합) */
export interface PhaseTransitionDeps {
  db: Db;
  ledger: { append(drafts: ScoringEventDraft[]): Promise<ScoringEvent[]> };
  /** RulesEvaluator 계약 재사용 (동기/비동기 반환 모두 허용 — app.ts와 동일) */
  rulesEvaluator: (
    rules: ScoringRule[],
    trigger: RuleTriggerContext,
  ) => RuleEvaluationResult | Promise<RuleEvaluationResult>;
  publisher: RealtimePublisher;
  leaderboard: {
    applyScoringEvent(
      eventId: string,
      ev: { teamId: string | null; type: string; pointsDelta: number; id: number },
    ): Promise<void>;
    getLeaderboard(
      eventSlug: string,
      myTeamId?: string,
    ): Promise<{ entries: LeaderboardEntry[] }>;
  };
}

const MODE_LABELS: Record<PhaseMode, { ko: string; en: string }> = {
  jeopardy: { ko: 'Jeopardy', en: 'Jeopardy' },
  attack_defense: { ko: 'Attack & Defense', en: 'Attack & Defense' },
  koth: { ko: 'King of the Hill', en: 'King of the Hill' },
};

/** 페이즈 공지 제목/본문 (FR-H3) — 이벤트 로케일로 한국어/영어 선택 */
function phaseAnnouncementCopy(
  event: EventRow,
  phase: { name: string; mode: string },
  action: PhaseTransitionAction,
): { title: string; body: string } {
  const locale = event.defaultLocale === 'en' ? 'en' : 'ko';
  const modeLabel = MODE_LABELS[phase.mode as PhaseMode]
    ? MODE_LABELS[phase.mode as PhaseMode][locale]
    : phase.mode;
  if (locale === 'en') {
    if (action === 'complete') {
      return {
        title: `Phase "${phase.name}" completed`,
        body: `Mode: ${modeLabel}. Results have been snapshotted.`,
      };
    }
    return {
      title: `Phase "${phase.name}" started`,
      body: `Mode: ${modeLabel}. The phase is now active.`,
    };
  }
  if (action === 'complete') {
    return {
      title: `페이즈 "${phase.name}" 종료`,
      body: `모드: ${modeLabel}. 결과가 스냅샷으로 기록되었습니다.`,
    };
  }
  return {
    title: `페이즈 "${phase.name}" 시작`,
    body: `모드: ${modeLabel}. 페이즈가 시작되었습니다.`,
  };
}

/**
 * 페이즈 전이를 실행한다 (API 라우트와 스케줄러 워커가 공유 — 단일 진실 경로).
 *
 * 멱등성 (ADR-004):
 * - 잘못된 전이는 PhaseTransitionError(409) — 중복 호출 안전.
 * - PHASE_BONUS 원장 키 `phase_bonus:{phaseId}:{teamId}` — 팀당 1회, 재시도 dedup.
 * - 스냅샷 insert는 onConflictDoNothing — 재완료 시 기존 행 보존 (불변).
 * - 규칙 초안 멱등 키는 evaluateRules가 생성 (`rule:{id}:{eventId}:...`).
 *
 * @returns 전이 결과 (공지/발동 트리거/auto-advance 정보 포함)
 * @throws PhaseTransitionError 404(이벤트/페이즈 없음) / 409(잘못된 전이)
 */
export async function performPhaseTransition(
  deps: PhaseTransitionDeps,
  eventId: string,
  phaseId: string,
  action: PhaseTransitionAction,
  actor: PhaseTransitionActor,
  now: Date = new Date(),
): Promise<PhaseTransitionResult> {
  const { db } = deps;
  const event = await db.query.events.findFirst({
    where: eq(eventsTable.id, eventId),
  });
  if (!event) {
    throw new PhaseTransitionError(404, `Event not found: ${eventId}`);
  }
  const [phase] = await db
    .select()
    .from(phases)
    .where(
      and(
        eq(phases.eventId, eventId),
        // 비-uuid 파라미터의 22P02를 피하기 위해 id를 text로 캐스팅 (hills.ts 동일 패턴)
        sql`${phases.id}::text = ${phaseId}`,
      ),
    )
    .limit(1);
  if (!phase) {
    throw new PhaseTransitionError(404, `Phase not found: ${phaseId}`);
  }
  if (!isValidPhaseTransition(phase.status, action)) {
    throw new PhaseTransitionError(
      409,
      `Invalid phase transition: ${phase.status} --${action}--> (allowed actions: ${PHASE_ACTION_FROM_STATUS[action].join(', ')})`,
    );
  }

  const auditActor: { type: 'user' | 'system'; id?: string; name?: string } = {
    type: actor.type,
    ...(actor.id !== undefined ? { id: actor.id } : {}),
    ...(actor.name !== undefined ? { name: actor.name } : {}),
  };

  if (action === 'start') {
    return performStart(deps, event, phase, auditActor, now);
  }
  if (action === 'complete') {
    return performComplete(deps, event, phase, auditActor, now);
  }
  return performSkip(deps, event, phase, auditActor, now);
}

/** start: upcoming/skipped → active (공지 + phase_started 규칙 + startBonus) */
async function performStart(
  deps: PhaseTransitionDeps,
  event: EventRow,
  phase: PhaseRow,
  actor: PhaseTransitionActor,
  now: Date,
): Promise<PhaseTransitionResult> {
  const { db } = deps;
  const startedAt = phase.startedAt ?? now; // skipped→active 재개 시 원본 시작 유지
  // 조건부 갱신 — 동시 전이 직렬화 (API 라우트 + 스케줄러 워커 경합): 페이즈가
  // 여전히 허용 원본 상태일 때만 전이한다. 0행이면 이미 전이된 것 — 409.
  const [updated] = await db
    .update(phases)
    .set({ status: 'active', startedAt, updatedAt: now })
    .where(
      and(
        eq(phases.id, phase.id),
        inArray(phases.status, [...PHASE_ACTION_FROM_STATUS.start]),
      ),
    )
    .returning();
  if (!updated) {
    throw new PhaseTransitionError(
      409,
      `Phase transition conflict: "${phase.slug}" already left a startable state (${phase.status})`,
    );
  }
  const newPhase = updated;

  // FR-H3: 공지 자동 생성 + 브로드캐스트 (시스텀 전이는 이벤트 createdBy로 FK 충족)
  const copy = phaseAnnouncementCopy(event, newPhase, 'start');
  const [announcement] = await db
    .insert(announcements)
    .values({
      eventId: event.id,
      title: copy.title,
      body: copy.body,
      priority: 'info',
      publishedAt: now,
      createdBy: actor.type === 'user' && actor.id ? actor.id : event.createdBy,
    })
    .returning();
  const announcementDto: Announcement = {
    id: announcement.id,
    eventId: announcement.eventId,
    title: announcement.title,
    body: announcement.body,
    priority: announcement.priority as Announcement['priority'],
    publishedAt: announcement.publishedAt ? announcement.publishedAt.toISOString() : null,
    createdBy: announcement.createdBy,
  };
  await deps.publisher.publishAnnouncement(event.slug, announcementDto);

  // 채점 이벤트 초안: startBonus(PHASE_BONUS, 팀당 1회) + 규칙(phase_started) — 원자 배칭
  const config = (newPhase.config ?? {}) as PhaseConfig;
  const drafts: ScoringEventDraft[] = [];
  if (typeof config.startBonus === 'number' && Number.isFinite(config.startBonus)) {
    const teamRows = await db
      .select({ id: teamsTable.id, slug: teamsTable.slug })
      .from(teamsTable)
      .where(eq(teamsTable.eventId, event.id));
    for (const team of teamRows) {
      drafts.push({
        eventId: event.id,
        teamId: team.id,
        type: 'PHASE_BONUS',
        source: 'system',
        pointsDelta: config.startBonus,
        idempotencyKey: `phase_bonus:${newPhase.id}:${team.id}`,
        subject: {
          phaseId: newPhase.id,
          phaseSlug: newPhase.slug,
          mode: newPhase.mode,
        },
      });
    }
  }

  // §3.5.5: phase_started 트리거 발동 — 규칙이 페이즈 시작에 반응 가능
  const rules = (event.scoringRules ?? []) as ScoringRule[];
  const rulesResult = await deps.rulesEvaluator(rules, {
    trigger: 'phase_started',
    subject: {
      eventId: event.id,
      teamId: null,
      teamSlug: null,
      phaseId: newPhase.id,
      phaseSlug: newPhase.slug,
      phaseName: newPhase.name,
      mode: newPhase.mode,
      // 멱등 키 결정성: 페이즈당 시작 1회 (재시도 시 같은 키 → 원장 dedup)
      uniqueRef: `phase:${newPhase.id}:started`,
    },
    context: {
      eventId: event.id,
      startsAt: event.startsAt ? event.startsAt.toISOString() : null,
      now: now.toISOString(),
      phaseId: newPhase.id,
    },
  });
  drafts.push(...rulesResult.events);

  // H1 공통 헬퍼 — 원장 append → 리더보드 반영 → 발행 배칭
  // (빈 초안이면 noop — 이전의 drafts.length>0 가드와 동일 의미)
  await persistAndPublishScoringEvents(deps, event.id, event.slug, drafts);

  // 규칙 알림 전달 (feed → 피드, announcement → WS 브로드캐스트 — submissions.ts 동일 패턴)
  for (const notification of rulesResult.notifications) {
    if (notification.channel === 'feed') {
      await deps.publisher.publishFeedItem(event.slug, {
        at: now.toISOString(),
        kind: 'system',
        text: notification.message,
      });
    } else {
      await deps.publisher.publishAnnouncement(event.slug, {
        id: newPhase.id,
        eventId: event.id,
        title: 'Rule notification',
        body: notification.message,
        priority: 'info',
        publishedAt: now.toISOString(),
        createdBy: 'system',
      });
    }
  }

  await db.insert(auditLog).values({
    eventId: event.id,
    actor,
    action: 'phase.transition',
    before: { phaseId: phase.id, slug: phase.slug, status: phase.status },
    after: {
      phaseId: newPhase.id,
      slug: newPhase.slug,
      status: 'active',
      startedAt: startedAt.toISOString(),
      triggeredBy: actor.type,
    },
  });

  return {
    phase: mapPhase(newPhase),
    announcement: announcementDto,
    firedTriggers: ['phase_started'],
  };
}

/** complete: active → completed (불변 스냅샷 FR-H6 + 공지 + autoAdvance) */
async function performComplete(
  deps: PhaseTransitionDeps,
  event: EventRow,
  phase: PhaseRow,
  actor: PhaseTransitionActor,
  now: Date,
): Promise<PhaseTransitionResult> {
  const { db } = deps;
  const startedAt = phase.startedAt ?? phase.createdAt;
  // 조건부 갱신 — performStart와 동일 패턴 (동시 전이 직렬화, 0행 = 409).
  const [updated] = await db
    .update(phases)
    .set({ status: 'completed', endedAt: now, updatedAt: now })
    .where(
      and(
        eq(phases.id, phase.id),
        inArray(phases.status, [...PHASE_ACTION_FROM_STATUS.complete]),
      ),
    )
    .returning();
  if (!updated) {
    throw new PhaseTransitionError(
      409,
      `Phase transition conflict: "${phase.slug}" is no longer completable (${phase.status})`,
    );
  }
  const newPhase = updated;

  // ── 불변 스냅샷 (FR-H6): 시간 창 [startedAt, now] 원장 폴드가 진실 원천 ──
  const eventRows = await db
    .select({
      teamId: scoringEvents.teamId,
      type: scoringEvents.type,
      pointsDelta: scoringEvents.pointsDelta,
      createdAt: scoringEvents.createdAt,
    })
    .from(scoringEvents)
    .where(
      and(
        eq(scoringEvents.eventId, event.id),
        sql`${scoringEvents.createdAt} >= ${startedAt}`,
        sql`${scoringEvents.createdAt} <= ${now}`,
      ),
    )
    .orderBy(asc(scoringEvents.id));
  const folds = foldPhaseScores(
    eventRows.map((r) => ({ ...r, createdAt: r.createdAt })),
  );

  // FR-G3 동점 체인: 총점 → 제출 수 → 최초 달성 시간 → FB 수 (hybrid.ts 재사용)
  const submissionRows = await db
    .select({ teamId: submissionsTable.teamId })
    .from(submissionsTable)
    .where(
      and(
        eq(submissionsTable.eventId, event.id),
        sql`${submissionsTable.createdAt} >= ${startedAt}`,
        sql`${submissionsTable.createdAt} <= ${now}`,
      ),
    );
  const submissionCountByTeam = new Map<string, number>();
  for (const row of submissionRows) {
    submissionCountByTeam.set(
      row.teamId,
      (submissionCountByTeam.get(row.teamId) ?? 0) + 1,
    );
  }

  // 이벤트의 전원 팀을 기준 행으로 (미참여 팀은 총점 0 — 페이즈 스냅샷 완전성)
  const teamRows = await db
    .select({ id: teamsTable.id })
    .from(teamsTable)
    .where(eq(teamsTable.eventId, event.id))
    .orderBy(asc(teamsTable.slug));
  const foldByTeam = new Map(folds.map((f) => [f.teamId, f]));
  const allTeamIds = [
    ...new Set([...teamRows.map((t) => t.id), ...folds.map((f) => f.teamId)]),
  ];

  const ranked = aggregateLeaderboard(
    allTeamIds.map((teamId) => {
      const fold = foldByTeam.get(teamId);
      return {
        teamId,
        submissionCount: fold ? submissionCountByTeam.get(teamId) ?? 0 : 0,
        firstAchievedAt: fold?.firstAchievedAt
          ? fold.firstAchievedAt.toISOString()
          : null,
        firstBloods: fold?.firstBloods ?? 0,
        phases: [
          {
            phaseKey: newPhase.slug,
            total: fold?.total ?? 0,
          },
        ],
      };
    }),
    'sum',
  );

  // 진출 판정 (FR-H5) — qualifier 미설정 시 전원 진출 (M4 최소 범위 기본값)
  const config = (newPhase.config ?? {}) as PhaseConfig;
  const cutoff = applyQualifierCutoff(
    ranked.map((r) => ({ teamId: r.teamId, rank: r.rank, total: r.total })),
    config.qualifier,
  );
  const advancedByTeam = new Map(cutoff.map((c) => [c.teamId, c.advanced]));

  const phaseMax = ranked.reduce((max, r) => Math.max(max, r.total), 0);
  const takenAt = now;
  for (const r of ranked) {
    const fold = foldByTeam.get(r.teamId);
    const breakdown: Record<string, number> = { ...(fold?.breakdown ?? {}) };
    await db
      .insert(phaseSnapshots)
      .values({
        phaseId: newPhase.id,
        teamId: r.teamId,
        total: r.total,
        breakdown,
        rank: r.rank,
        advanced: advancedByTeam.get(r.teamId) ?? false,
        phaseMax,
        takenAt,
      })
      // 불변 보존: 같은 페이즈 재완료(재시도) 시 기존 행 유지 (FR-H6)
      .onConflictDoNothing();
  }

  // 종료 공지 (FR-H3)
  const copy = phaseAnnouncementCopy(event, newPhase, 'complete');
  const [announcement] = await db
    .insert(announcements)
    .values({
      eventId: event.id,
      title: copy.title,
      body: copy.body,
      priority: 'info',
      publishedAt: now,
      createdBy: actor.type === 'user' && actor.id ? actor.id : event.createdBy,
    })
    .returning();
  const announcementDto: Announcement = {
    id: announcement.id,
    eventId: announcement.eventId,
    title: announcement.title,
    body: announcement.body,
    priority: announcement.priority as Announcement['priority'],
    publishedAt: announcement.publishedAt ? announcement.publishedAt.toISOString() : null,
    createdBy: announcement.createdBy,
  };
  await deps.publisher.publishAnnouncement(event.slug, announcementDto);

  await db.insert(auditLog).values({
    eventId: event.id,
    actor,
    action: 'phase.transition',
    before: { phaseId: phase.id, slug: phase.slug, status: phase.status },
    after: {
      phaseId: newPhase.id,
      slug: newPhase.slug,
      status: 'completed',
      endedAt: now.toISOString(),
      snapshotTeams: ranked.length,
      phaseMax,
      triggeredBy: actor.type,
    },
  });

  // auto-advance (M4 §3.1): 다음 upcoming 페이즈 자동 시작 — 기본 true, 기본값 오버라이드 가능
  const hybridConfig = ((event.config ?? {}) as EventConfig).hybrid;
  if (hybridConfig?.autoAdvance !== false) {
    const [next] = await db
      .select()
      .from(phases)
      .where(
        and(
          eq(phases.eventId, event.id),
          eq(phases.status, 'upcoming'),
          sql`${phases.order} >= ${newPhase.order}`,
        ),
      )
      .orderBy(asc(phases.order), asc(phases.slug))
      .limit(1);
    if (next && next.id !== newPhase.id) {
      const advanced = await performPhaseTransition(
        deps,
        event.id,
        next.id,
        'start',
        actor,
        now,
      );
      return {
        phase: mapPhase(newPhase),
        announcement: announcementDto,
        firedTriggers: ['phase_started'],
        advancedPhase: advanced.phase,
      };
    }
  }

  return {
    phase: mapPhase(newPhase),
    announcement: announcementDto,
    firedTriggers: [],
  };
}

/** skip: upcoming/active → skipped (스냅샷/공지/규칙 없음 — 문서화된 결정) */
async function performSkip(
  deps: PhaseTransitionDeps,
  event: EventRow,
  phase: PhaseRow,
  actor: PhaseTransitionActor,
  now: Date,
): Promise<PhaseTransitionResult> {
  const { db } = deps;
  // 조건부 갱신 — performStart와 동일 패턴 (동시 전이 직렬화, 0행 = 409).
  const [updated] = await db
    .update(phases)
    .set({ status: 'skipped', endedAt: phase.endedAt ?? now, updatedAt: now })
    .where(
      and(
        eq(phases.id, phase.id),
        inArray(phases.status, [...PHASE_ACTION_FROM_STATUS.skip]),
      ),
    )
    .returning();
  if (!updated) {
    throw new PhaseTransitionError(
      409,
      `Phase transition conflict: "${phase.slug}" cannot be skipped (${phase.status})`,
    );
  }
  const newPhase = updated;
  await db.insert(auditLog).values({
    eventId: event.id,
    actor,
    action: 'phase.transition',
    before: { phaseId: phase.id, slug: phase.slug, status: phase.status },
    after: { phaseId: newPhase.id, slug: newPhase.slug, status: 'skipped', triggeredBy: actor.type },
  });
  return { phase: mapPhase(newPhase), firedTriggers: [] };
}

// ─────────────────────────────────────────────
// 라우트 플러그인
// ─────────────────────────────────────────────

/** PUT 게이트: 페이즈 목록 교체는 라이브 전 이전 상태에서만 (draft/published) */
const REPLACEABLE_STATUSES = new Set(['draft', 'published']);

/**
 * 하이브리드 페이즈 라우트 — challenges.ts/hills.ts와 동일 패턴:
 * 팩토리가 FastifyPluginAsync를 반환하고 앱이 `/api` prefix로 등록한다.
 */
export function phasesRoutes(deps: AppDeps, _options: AppOptions): FastifyPluginAsync {
  const { db } = deps;

  /** 전이 실행에 필요한 AppDeps 부분집합 (performPhaseTransition 계약) */
  const transitionDeps: PhaseTransitionDeps = {
    db,
    ledger: deps.ledger,
    rulesEvaluator: deps.rulesEvaluator,
    publisher: deps.publisher,
    leaderboard: deps.leaderboard,
  };

  return async function phasesPlugin(app: FastifyInstance) {
    /** 이벤트 스코프에서 페이즈 해석 — 없으면 Fastify 404 */
    async function resolvePhase(eventId: string, phaseId: string): Promise<PhaseRow> {
      const [row] = await db
        .select()
        .from(phases)
        .where(
          and(
            eq(phases.eventId, eventId),
            sql`${phases.id}::text = ${phaseId}`,
          ),
        )
        .limit(1);
      if (!row) throw app.httpErrors.notFound(`Phase not found: ${phaseId}`);
      return row;
    }

    // GET /api/events/:slug/phases — 공개 읽기 (관전 모드, status 포함)
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/phases',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404 (서브리지소트 공개 읽기 게이트)
        assertEventReadable(app, req.user, event);
        const rows = await db
          .select()
          .from(phases)
          .where(eq(phases.eventId, event.id))
          .orderBy(asc(phases.order), asc(phases.slug));
        return { phases: rows.map(mapPhase) };
      },
    );

    // PUT /api/events/:slug/phases — 페이즈 목록 교체 (드래프트 계열 이벤트만)
    app.put<{ Params: { slug: string } }>(
      '/events/:slug/phases',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        if (!REPLACEABLE_STATUSES.has(event.status)) {
          throw app.httpErrors.conflict(
            `Phases can only be replaced while the event is draft or published (current: ${event.status})`,
          );
        }
        const parsed = replacePhasesSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const inputs = parsed.data.phases;

        // 페이로드 내 slug 중복 검증 (DB 유니크 인덱스 이전의 명확한 400)
        const seen = new Set<string>();
        for (const input of inputs) {
          if (seen.has(input.slug)) {
            throw app.httpErrors.badRequest(
              `Duplicate phase slug in payload: ${input.slug}`,
            );
          }
          seen.add(input.slug);
        }

        const existing = await db
          .select()
          .from(phases)
          .where(eq(phases.eventId, event.id));
        const existingBySlug = new Map(existing.map((p) => [p.slug, p]));
        const now = new Date();

        // 전체 교체를 단일 트랜잭션으로 래핑한다 (원자성) — 루프 중 실패
        // (예: 런타임 상태 페이즈 삭제 거부 409) 시 이전 루프의 부분 쓰기가
        // 롤백되어 "교체" 계약이 성립한다 (멱등 재시도로 수렴).
        await db.transaction(async (tx) => {
          for (const input of inputs) {
            const config = input.config ?? {};
            const existingPhase = existingBySlug.get(input.slug);
            if (existingPhase) {
              // 런타임 필드(status/startedAt/endedAt) 보존 — 설정 필드만 갱신
              await tx
                .update(phases)
                .set({
                  name: input.name,
                  mode: input.mode,
                  order: input.order,
                  config,
                  scheduledStartAt: input.scheduledStartAt
                    ? new Date(input.scheduledStartAt)
                    : null,
                  scheduledEndAt: input.scheduledEndAt
                    ? new Date(input.scheduledEndAt)
                    : null,
                  updatedAt: now,
                })
                .where(eq(phases.id, existingPhase.id));
            } else {
              await tx.insert(phases).values({
                eventId: event.id,
                slug: input.slug,
                name: input.name,
                mode: input.mode,
                order: input.order,
                config,
                status: 'upcoming',
                scheduledStartAt: input.scheduledStartAt
                  ? new Date(input.scheduledStartAt)
                  : null,
                scheduledEndAt: input.scheduledEndAt
                  ? new Date(input.scheduledEndAt)
                  : null,
              });
            }
          }

          // 페이로드에 없는 기존 페이즈: upcoming만 삭제 허용 (런타임 상태 보존)
          for (const existingPhase of existing) {
            if (seen.has(existingPhase.slug)) continue;
            if (existingPhase.status !== 'upcoming') {
              throw app.httpErrors.conflict(
                `Phase "${existingPhase.slug}" has runtime status "${existingPhase.status}" and cannot be removed by replacement (include it in the payload or complete/skip it first)`,
              );
            }
            await tx.delete(phases).where(eq(phases.id, existingPhase.id));
          }
        });

        const rows = await db
          .select()
          .from(phases)
          .where(eq(phases.eventId, event.id))
          .orderBy(asc(phases.order), asc(phases.slug));
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'phase.list_replaced',
          before: {
            phases: existing.map((p) => ({ slug: p.slug, status: p.status })),
          },
          after: {
            phases: rows.map((p) => ({ slug: p.slug, status: p.status })),
          },
        });
        return { phases: rows.map(mapPhase) };
      },
    );

    // POST /api/events/:slug/phases/:phaseId/transition — 수동 전이 (FR-H3)
    app.post<{ Params: { slug: string; phaseId: string } }>(
      '/events/:slug/phases/:phaseId/transition',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const parsed = transitionSchema.safeParse(req.body ?? {});
        if (!parsed.success) throw badRequest(app, parsed.error);

        try {
          const result = await performPhaseTransition(
            transitionDeps,
            event.id,
            req.params.phaseId,
            parsed.data.action,
            { type: 'user', id: user.id, name: user.displayName },
          );
          return result;
        } catch (err) {
          if (err instanceof PhaseTransitionError) {
            if (err.code === 404) throw app.httpErrors.notFound(err.message);
            throw app.httpErrors.conflict(err.message);
          }
          throw err;
        }
      },
    );

    // GET /api/events/:slug/phases/:phaseId/snapshots — 불변 페이즈 결과 (FR-H6)
    app.get<{ Params: { slug: string; phaseId: string } }>(
      '/events/:slug/phases/:phaseId/snapshots',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404
        assertEventReadable(app, req.user, event);
        const phase = await resolvePhase(event.id, req.params.phaseId);
        const rows = await db
          .select()
          .from(phaseSnapshots)
          .where(eq(phaseSnapshots.phaseId, phase.id))
          .orderBy(asc(phaseSnapshots.rank), asc(phaseSnapshots.teamId));
        return { snapshots: rows.map(mapPhaseSnapshot) };
      },
    );

    // GET /api/events/:slug/phases/:phaseId/leaderboard — 페이즈별 리더보드 (M4 §5.3)
    // 리더보드 서비스의 페이즈 메서드(PhaseLeaderboardExtras)가 있으면 위임,
    // 없으면 원장 시간 창 폴드로 직접 계산한다 (임의 LeaderboardService 구현체 호환).
    app.get<{ Params: { slug: string; phaseId: string } }>(
      '/events/:slug/phases/:phaseId/leaderboard',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404
        assertEventReadable(app, req.user, event);
        const phase = await resolvePhase(event.id, req.params.phaseId);
        const myTeamId = req.user
          ? (await findUserTeamsInEvent(db, req.user.id, event.id))[0]?.team.id
          : undefined;

        const lbExtras = deps.leaderboard as Partial<PhaseLeaderboardExtras>;
        if (lbExtras.getPhaseLeaderboard) {
          const lb = await lbExtras.getPhaseLeaderboard(
            event.slug,
            phase.slug,
            myTeamId,
          );
          const response: LeaderboardResponse & {
            phaseId: string;
            phaseSlug: string;
          } = {
            eventId: event.id,
            phaseId: phase.id,
            phaseSlug: phase.slug,
            updatedAt: lb.updatedAt,
            entries: lb.entries,
            myTeam: lb.myTeam,
          };
          return response;
        }

        // 폴백: 시간 창 폴드 (서비스가 페이즈 메서드를 제공하지 않는 구현체 — 테스트 fake 포함)
        const startedAt =
          phase.startedAt ?? phase.scheduledStartAt ?? phase.createdAt;
        const endedAt =
          phase.endedAt ?? (phase.status === 'active' ? new Date() : startedAt);
        const eventRows =
          phase.status === 'upcoming'
            ? []
            : await db
                .select({
                  teamId: scoringEvents.teamId,
                  type: scoringEvents.type,
                  pointsDelta: scoringEvents.pointsDelta,
                  createdAt: scoringEvents.createdAt,
                })
                .from(scoringEvents)
                .where(
                  and(
                    eq(scoringEvents.eventId, event.id),
                    sql`${scoringEvents.createdAt} >= ${startedAt}`,
                    sql`${scoringEvents.createdAt} <= ${endedAt}`,
                  ),
                )
                .orderBy(asc(scoringEvents.id));
        const folds = foldPhaseScores(eventRows);
        const pairs = folds.map((f) => ({ teamId: f.teamId, total: f.total }));
        const ranks = computeRank(pairs);
        const entries: LeaderboardEntry[] = folds.map((f, i) => ({
          rank: ranks[i] ?? i + 1,
          teamId: f.teamId,
          teamSlug: f.teamId,
          teamName: f.teamId,
          total: f.total,
          // 기본 버킷 전체 + 폴드 분해 병합 (ScoreBreakdown 계약 충족)
          breakdown: { ...EMPTY_BREAKDOWN, ...f.breakdown },
        }));
        const response: LeaderboardResponse & { phaseId: string; phaseSlug: string } = {
          eventId: event.id,
          phaseId: phase.id,
          phaseSlug: phase.slug,
          updatedAt: new Date().toISOString(),
          entries,
          myTeam: myTeamId
            ? (entries.find((e) => e.teamId === myTeamId) ?? null)
            : null,
        };
        return response;
      },
    );
  };
}

/**
 * 편의 래퍼 — buildApp 외부(테스트/스크립트)에서 phases 라우트를 등록한다.
 * 사용법: `registerPhasesRoutes(app, deps, options)` (buildApp과 동일하게
 * `/api` prefix로 등록된다).
 */
export function registerPhasesRoutes(
  app: FastifyInstance,
  deps: AppDeps,
  options: AppOptions,
): void {
  void app.register(phasesRoutes(deps, options), { prefix: '/api' });
}