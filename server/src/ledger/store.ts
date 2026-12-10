/**
 * 채점 원장 스토어 — ADR-004 이벤트 소싱 채점.
 *
 * 진원지는 이 원장뿐이다 (docs/03-data-model.md §3.1): 점수는 스칼라 컬럼이
 * 아니라 `scoring_events` 폴드 파생물이며, 리플레이로 100% 재현되어야 한다.
 *
 * 멱등성: 모든 append는 `idempotency_key` UNIQUE 제약 + ON CONFLICT DO NOTHING으로
 * 재시도/동시성 안전하다. 같은 키로 두 번 append해도 원장에는 행이 하나이고,
 * 반환값은 draft당 행 하나를 항상 보장한다.
 */
import { and, asc, eq, inArray, lte } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { ScoreBreakdown, ScoringEventType } from '@flagstorm/shared';
import { scoringEvents, type ScoringEventRow } from '../db/schema.js';
import type { FoldableEvent, ScoringEventDraft } from './types.js';

/**
 * 이벤트 타입 → 점수 버킷 매핑 (ScoreBreakdown 6버킷).
 *
 * - jeopardy:  FLAG_SOLVED, FIRST_BLOOD, SECOND_BLOOD, HINT_COST
 *              (HINT_COST는 음수 delta지만 jeopardy 채점의 일부로 버킷팅)
 * - attack:    AD_ATTACK_POINT
 * - defense:   AD_DEFENSE_POINT, AD_DOWNTIME_PENALTY
 * - koth:      KOTH_HOLD, KOTH_CAPTURE_BONUS
 * - bonus:     PHASE_BONUS, 그리고 양수(0 포함) RULE_EFFECT
 * - penalty:   DECAY_APPLY, ADMIN_ADJUSTMENT, 그리고 음수 RULE_EFFECT
 * - range:     RANGE_OBJECTIVE_POINT, RANGE_UPTIME_BONUS, RANGE_QUOTA_PENALTY
 *              (M5 레인지 — QUOTA_PENALTY는 음수 delta지만 range 버킷에 속한다)
 *
 * RULE_EFFECT는 부호가 버킷을 결정한다: delta >= 0 → bonus, delta < 0 → penalty.
 * 불변식: total = jeopardy + attack + defense + koth + bonus + penalty + range
 *        = sum(delta) (range는 레인지 채점 활성 이벤트에서만 0이 아님).
 */
const BUCKET_BY_TYPE: Record<ScoringEventType, keyof ScoreBreakdown> = {
  FLAG_SOLVED: 'jeopardy',
  FIRST_BLOOD: 'jeopardy',
  SECOND_BLOOD: 'jeopardy',
  HINT_COST: 'jeopardy',
  AD_ATTACK_POINT: 'attack',
  AD_DEFENSE_POINT: 'defense',
  AD_DOWNTIME_PENALTY: 'defense',
  KOTH_HOLD: 'koth',
  KOTH_CAPTURE_BONUS: 'koth',
  PHASE_BONUS: 'bonus',
  DECAY_APPLY: 'penalty',
  ADMIN_ADJUSTMENT: 'penalty',
  RULE_EFFECT: 'bonus', // RUNTIME: 부호에 따라 penalty로 재매핑됨
  RANGE_OBJECTIVE_POINT: 'range',
  RANGE_UPTIME_BONUS: 'range',
  RANGE_QUOTA_PENALTY: 'range',
};

/** ScoreBreakdown의 숫자 버킷 필드 키 */
type BucketKey = keyof ScoreBreakdown;

/**
 * 이벤트 목록을 점수 분해로 폴드하는 순수 함수 (DB 불필요 — 단위 테스트 가능).
 *
 * 입력 순서는 합산에 영향이 없다 (버킷별 단순 덧셈). `foldAt`의 시점 의미는
 * 호출자가 잘라낸 부분 목록으로 결정된다.
 *
 * 불변식: 반환 버킷의 합 = 입력 delta의 합 (항상 성립).
 */
export function foldScoringEvents(events: FoldableEvent[]): ScoreBreakdown {
  const breakdown: ScoreBreakdown = {
    jeopardy: 0,
    attack: 0,
    defense: 0,
    koth: 0,
    bonus: 0,
    penalty: 0,
    range: 0,
  };
  for (const event of events) {
    let bucket: BucketKey;
    if (event.type === 'RULE_EFFECT') {
      // 규칙 효과는 부호로 버킷 결정: 양수 → bonus, 음수 → penalty
      bucket = event.pointsDelta < 0 ? 'penalty' : 'bonus';
    } else {
      bucket = BUCKET_BY_TYPE[event.type];
    }
    breakdown[bucket] = (breakdown[bucket] ?? 0) + event.pointsDelta;
  }
  return breakdown;
}

/** DB 행 → 순수 폴드 입력 변환 (스키마상 type은 text라 계약 타입으로 캐스트) */
function toFoldable(rows: ScoringEventRow[]): FoldableEvent[] {
  return rows.map((row) => ({
    type: row.type as ScoringEventType,
    pointsDelta: row.pointsDelta,
  }));
}

/**
 * 채점 원장 (append-only) 스토어.
 *
 * UPDATE/DELETE는 제공하지 않는다 — 원장 불변성 (docs/03-data-model.md §1.6).
 * 점수 역행은 DECAY_APPLY / ADMIN_ADJUSTMENT / 음수 RULE_EFFECT 타입으로만
 * 표현된다 (§3.3 단조성).
 *
 * @typeParam TSchema — Stream A가 구성한 drizzle 스키마 제네릭을 그대로 받는다.
 */
export class LedgerStore<TSchema extends Record<string, unknown> = Record<string, never>> {
  constructor(private readonly db: NodePgDatabase<TSchema>) {}

  /**
   * 채점 이벤트 초안을 원장에 추가한다 (멱등).
   *
   * - `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING` — 같은 키 재시도는
   *   새 행을 만들지 않는다.
   * - 충돌로 건너뛴 키는 기존 행을 조회해 채우므로, 반환 배열은 항상
   *   **draft당 행 하나**를 가진다 (배치 내 키 중복 시에도 동일 행 참조).
   * - 동시 append 안전성: 키 UNIQUE 제약 + DO NOTHING이 직렬화하며, 조회는
   *   INSERT 완료(커밋 포함) 후 수행되므로 상대 트랜잭션의 행을 반드시 집는다.
   * - pointsDelta는 정수 컬럼(int)이므로 `Math.trunc`로 절단 후 저장한다
   *   (엔진은 이미 정수 delta를 생성해야 한다 — 문서화된 방어).
   */
  async append(drafts: ScoringEventDraft[]): Promise<ScoringEventRow[]> {
    if (drafts.length === 0) return [];

    const inserted = await this.db
      .insert(scoringEvents)
      .values(
        drafts.map((draft) => ({
          eventId: draft.eventId,
          teamId: draft.teamId,
          type: draft.type,
          source: draft.source,
          pointsDelta: Math.trunc(draft.pointsDelta),
          idempotencyKey: draft.idempotencyKey,
          subject: draft.subject,
        })),
      )
      .onConflictDoNothing({ target: scoringEvents.idempotencyKey })
      .returning();

    const rowsByKey = new Map<string, ScoringEventRow>();
    for (const row of inserted) rowsByKey.set(row.idempotencyKey, row);

    // 충돌(DO NOTHING)로 건너뛴 키 → 기존 행 조회
    const uniqueKeys = [...new Set(drafts.map((d) => d.idempotencyKey))];
    const missingKeys = uniqueKeys.filter((key) => !rowsByKey.has(key));
    if (missingKeys.length > 0) {
      const existing = await this.db
        .select()
        .from(scoringEvents)
        .where(inArray(scoringEvents.idempotencyKey, missingKeys));
      for (const row of existing) rowsByKey.set(row.idempotencyKey, row);
    }

    return drafts.map((draft) => {
      const row = rowsByKey.get(draft.idempotencyKey);
      if (!row) {
        // 불변식 위반: INSERT가 반환한 행도, 기존 행 조회에도 키가 없으면
        // 트랜잭션 격리 예외 등 비정상 상태 — 조용히 undefined를 반환하지 않는다.
        throw new Error(
          `LedgerStore.append: no ledger row for idempotency key "${draft.idempotencyKey}"`,
        );
      }
      return row;
    });
  }

  /**
   * 이벤트의 원장 전체를 id 오름차순(=기록 순서)으로 리플레이한다.
   * ADR-004 리플레이 기준: 이 순서 그대로 폴드하면 점수가 100% 재현된다.
   */
  async replay(eventId: string): Promise<ScoringEventRow[]> {
    return this.db
      .select()
      .from(scoringEvents)
      .where(eq(scoringEvents.eventId, eventId))
      .orderBy(asc(scoringEvents.id));
  }

  /**
   * 이벤트의 현재 점수 분해 (전체 원장 폴드).
   * @param teamId — 지정 시 `team_id = teamId`인 이벤트만 폴드한다.
   *   team_id가 NULL인 이벤트는 필터링 시 제외된다 (엄격 일치).
   */
  async fold(eventId: string, teamId?: string): Promise<ScoreBreakdown> {
    const rows = await this.replay(eventId);
    const filtered = teamId ? rows.filter((row) => row.teamId === teamId) : rows;
    return foldScoringEvents(toFoldable(filtered));
  }

  /**
   * 시점 폴드: `id <= upToId`인 이벤트까지만 폴드한다 (리플레이 재현/감사용).
   * @param teamId — fold와 동일한 엄격 일치 필터.
   */
  async foldAt(
    eventId: string,
    upToId: number,
    teamId?: string,
  ): Promise<ScoreBreakdown> {
    const conditions = [
      eq(scoringEvents.eventId, eventId),
      lte(scoringEvents.id, upToId),
    ];
    if (teamId) conditions.push(eq(scoringEvents.teamId, teamId));

    const rows = await this.db
      .select()
      .from(scoringEvents)
      .where(and(...conditions))
      .orderBy(asc(scoringEvents.id));
    return foldScoringEvents(toFoldable(rows));
  }
}