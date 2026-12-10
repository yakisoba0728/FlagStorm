/**
 * Stream A 테스트용 인메모리 테스트 더블 — Stream B/C 계약 기반.
 * (테스트 인프라이지 플레이스홀더가 아니다 — 계약 타입을 직접 구현한다.)
 */
import type {
  Announcement,
  FlagConfig,
  Instance,
  LeaderboardEntry,
  ScoringEvent,
  ScoringRule,
  WsFeedItem,
} from '@flagstorm/shared';
import type {
  JeopardyEngineLike,
  LedgerStoreLike,
  RulesEvaluator,
} from '../src/app.js';
import type { ScoringEventDraft } from '../src/ledger/types.js';
import type {
  JeopardySolveInput,
  RuleEvaluationResult,
  RuleTriggerContext,
} from '../src/engines/types.js';
import type {
  LeaderboardService,
  RealtimePublisher,
} from '../src/realtime/types.js';

/** 메모리 원장 — 멱등 append (idempotencyKey 기준 중복 무시), 단조 id 발급 */
export class FakeLedger implements LedgerStoreLike {
  events: ScoringEvent[] = [];
  private seq = 0;

  async append(drafts: ScoringEventDraft[]): Promise<ScoringEvent[]> {
    const out: ScoringEvent[] = [];
    for (const draft of drafts) {
      const existing = this.events.find(
        (e) => e.idempotencyKey === draft.idempotencyKey,
      );
      if (existing) {
        out.push(existing);
        continue;
      }
      const event: ScoringEvent = {
        id: ++this.seq,
        eventId: draft.eventId,
        teamId: draft.teamId,
        type: draft.type,
        source: draft.source,
        pointsDelta: draft.pointsDelta,
        idempotencyKey: draft.idempotencyKey,
        subject: draft.subject,
        createdAt: new Date().toISOString(),
      };
      this.events.push(event);
      out.push(event);
    }
    return out;
  }
}

/**
 * 메모리 Jeopardy 엔진 — 정적 플래그만 검증 (regex/dynamic_hmac는 false).
 * computeSolveEvents: FLAG_SOLVED(배점) + 퍼스트 블러드 시 FIRST_BLOOD(보너스).
 */
export class FakeJeopardyEngine implements JeopardyEngineLike {
  validateCalls: Array<{
    flag: FlagConfig;
    submitted: string;
    normalization: { trim: boolean; caseInsensitive: boolean };
    teamSlug: string;
    challengeSlug: string;
    eventSecret: string;
  }> = [];
  solveCalls: JeopardySolveInput[] = [];

  validateFlag(input: {
    flag: FlagConfig;
    submitted: string;
    normalization: { trim: boolean; caseInsensitive: boolean };
    teamSlug: string;
    challengeSlug: string;
    eventSecret: string;
  }): { correct: boolean; normalized: string } {
    this.validateCalls.push(input);
    const { trim, caseInsensitive } = input.normalization;
    const normalize = (value: string): string => {
      let v = value;
      if (trim) v = v.trim();
      if (caseInsensitive) v = v.toLowerCase();
      return v;
    };
    const expected =
      input.flag.type === 'static' && typeof input.flag.value === 'string'
        ? input.flag.value
        : '';
    const correct =
      input.flag.type === 'static' &&
      expected !== '' &&
      normalize(input.submitted) === normalize(expected);
    return { correct, normalized: normalize(input.submitted) };
  }

  async computeSolveEvents(
    input: JeopardySolveInput,
  ): Promise<ScoringEventDraft[]> {
    this.solveCalls.push(input);
    if (!input.challenge) return [];
    const drafts: ScoringEventDraft[] = [
      {
        eventId: input.event.id,
        teamId: input.team.id,
        type: 'FLAG_SOLVED',
        source: 'native',
        pointsDelta: input.challenge.points,
        idempotencyKey: `flag:${input.team.id}:${input.challenge.id}`,
        subject: {
          challengeSlug: input.challenge.slug,
          category: input.challenge.category,
          mode: 'jeopardy',
        },
      },
    ];
    if (input.isFirstBloodOverall) {
      const bonus =
        input.challenge.config.firstBloodBonus ??
        input.event.config.jeopardy?.firstBloodBonus ??
        0;
      drafts.push({
        eventId: input.event.id,
        teamId: input.team.id,
        type: 'FIRST_BLOOD',
        source: 'native',
        pointsDelta: bonus,
        idempotencyKey: `firstblood:${input.challenge.id}`,
        subject: {
          challengeSlug: input.challenge.slug,
          mode: 'jeopardy',
        },
      });
    }
    return drafts;
  }
}

/** 규칙 오버레이 평가 이벤트 초안 부분 정의 */
export type FakeRuleEvent = Partial<ScoringEventDraft> &
  Pick<ScoringEventDraft, 'type' | 'pointsDelta'>;

/** 규칙 알림 (RuleEvaluationResult['notifications'] 항목과 동일 형태) */
export interface FakeRuleNotification {
  channel: 'feed' | 'announcement';
  message: string;
}

/**
 * 메모리 규칙 평가기 — 호출을 기록하고 설정된 규칙 이벤트/알림을 반환한다.
 * 초안의 eventId/teamId는 트리거 컨텍스트(context.eventId/teamId)에서 채운다.
 */
export function createFakeRulesEvaluator(
  ruleEvents: FakeRuleEvent[] = [],
  notifications: FakeRuleNotification[] = [],
) {
  const calls: Array<{ rules: ScoringRule[]; trigger: RuleTriggerContext }> = [];
  const fn = async (
    rules: ScoringRule[],
    trigger: RuleTriggerContext,
  ): Promise<RuleEvaluationResult> => {
    calls.push({ rules, trigger });
    const eventId =
      typeof trigger.context?.eventId === 'string'
        ? trigger.context.eventId
        : 'unknown-event';
    const teamId =
      typeof trigger.context?.teamId === 'string' ? trigger.context.teamId : null;
    const events: ScoringEventDraft[] = ruleEvents.map((draft, i) => ({
      eventId: draft.eventId ?? eventId,
      teamId: draft.teamId !== undefined ? draft.teamId : teamId,
      type: draft.type,
      source: draft.source ?? ('rule' as const),
      pointsDelta: draft.pointsDelta,
      idempotencyKey: draft.idempotencyKey ?? `fake-rule:${i}`,
      subject: draft.subject ?? {},
    }));
    return { events, notifications };
  };
  return Object.assign(fn, { calls });
}

/** 메모리 퍼블리셔 — 발행 호출을 배열로 기록 */
export class FakePublisher implements RealtimePublisher {
  leaderboards: Array<{ eventSlug: string; entries: LeaderboardEntry[] }> = [];
  feedItems: Array<{
    eventSlug: string;
    item: Omit<WsFeedItem, 'id'> & { id?: string };
  }> = [];
  announcements: Array<{ eventSlug: string; announcement: Announcement }> = [];
  instances: Array<{
    eventSlug: string;
    teamSlug: string;
    instance: Instance;
  }> = [];

  async publishLeaderboard(
    eventSlug: string,
    entries: LeaderboardEntry[],
  ): Promise<void> {
    this.leaderboards.push({ eventSlug, entries });
  }

  async publishFeedItem(
    eventSlug: string,
    item: Omit<WsFeedItem, 'id'> & { id?: string },
  ): Promise<void> {
    this.feedItems.push({ eventSlug, item });
  }

  async publishAnnouncement(
    eventSlug: string,
    announcement: Announcement,
  ): Promise<void> {
    this.announcements.push({ eventSlug, announcement });
  }

  async publishInstanceUpdate(
    eventSlug: string,
    teamSlug: string,
    instance: Instance,
  ): Promise<void> {
    this.instances.push({ eventSlug, teamSlug, instance });
  }
}

/**
 * 메모리 리더보드 — applyScoringEvent를 합계로 누적하고,
 * getLeaderboard는 사전 설정(presetEntries) 또는 누적 합계에서 항목을 만든다.
 */
export class FakeLeaderboard implements LeaderboardService {
  applied: Array<{
    eventId: string;
    teamId: string | null;
    type: string;
    pointsDelta: number;
    id: number;
  }> = [];
  snapshots: string[] = [];
  restored: string[] = [];

  private preset = new Map<string, LeaderboardEntry[]>();
  private totals = new Map<string, Map<string, number>>(); // eventId → teamId → total

  presetEntries(eventSlug: string, entries: LeaderboardEntry[]): void {
    this.preset.set(eventSlug, entries);
  }

  async applyScoringEvent(
    eventId: string,
    ev: { teamId: string | null; type: string; pointsDelta: number; id: number },
  ): Promise<void> {
    this.applied.push({ eventId, ...ev });
    if (ev.teamId) {
      const totals = this.totals.get(eventId) ?? new Map<string, number>();
      totals.set(ev.teamId, (totals.get(ev.teamId) ?? 0) + ev.pointsDelta);
      this.totals.set(eventId, totals);
    }
  }

  async getLeaderboard(
    eventSlug: string,
    myTeamId?: string,
  ): Promise<{
    updatedAt: string;
    entries: LeaderboardEntry[];
    myTeam: LeaderboardEntry | null;
  }> {
    const entries =
      this.preset.get(eventSlug) ?? this.deriveEntries();
    return {
      updatedAt: new Date().toISOString(),
      entries,
      myTeam: myTeamId
        ? (entries.find((e) => e.teamId === myTeamId) ?? null)
        : null,
    };
  }

  private deriveEntries(): LeaderboardEntry[] {
    const flat = [...this.totals.values()].flatMap((totals) => [
      ...totals.entries(),
    ]);
    flat.sort((a, b) => b[1] - a[1]);
    return flat.map(([teamId, total], i) => ({
      rank: i + 1,
      teamId,
      teamSlug: `team-${teamId.slice(0, 8)}`,
      teamName: `Team ${teamId.slice(0, 8)}`,
      total,
      breakdown: {
        jeopardy: total,
        attack: 0,
        defense: 0,
        koth: 0,
        bonus: 0,
        penalty: 0,
      },
    }));
  }

  async snapshot(eventId: string): Promise<void> {
    this.snapshots.push(eventId);
  }

  async restoreFromLedger(eventId: string): Promise<void> {
    this.restored.push(eventId);
  }
}