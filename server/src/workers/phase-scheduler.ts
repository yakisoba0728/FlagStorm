/**
 * PhaseSchedulerWorker — 하이브리드 페이즈 자동 전이 워커 (M4 T5, §3.1/§7.3).
 *
 * 설계 원칙 (HealthCheckWorker/TtlReclaimWorker와 동일):
 * - 전이 실행 자체는 performPhaseTransition(api/phases.ts)이 담당하며, 이 워커는
 *   "만기 판정 + 호출"만 한다. 실제 전이는 주입된 performTransition 콜백으로
 *   수행되므로 DB 스키마/엔진과 결합하지 않는다 (테스트는 fake 콜백으로 가능).
 * - 멱등성: performPhaseTransition이 상태 머신 검증을 수행하므로 (잘못된 전이는
 *   409), 만기 판정이 같은 페이즈에 중복 발화해도 안전하다. 스윕 전 페이즈를
 *   최신 상태로 재조회하여 이미 전이된 페이즈는 건너뛴다.
 * - 만기 규칙 (M4 §3.1):
 *   - upcoming + scheduledStartAt <= now        → 'start'
 *   - active   + scheduledEndAt <= now          → 'complete'
 *   - scheduledStartAt/EndAt가 없는 페이즈는 수동 전이만 (문서화된 결정).
 * - 처리 순서: complete 먼저, start 나중 — 현재 페이즈 종료를 다음 페이즈 시작이
 *   방해한다. autoAdvance가 켜져 있으면 complete의 재귀 전이가 다음을 시작시키므로,
 *   start 스윕은 이미 active인 페이즈를 건너뛴다 (재조회로 검증).
 * - time_elapsed 트리거(M4 최소: 스케줄러 루프에서 발동, §9.6)는 호출자가
 *   onTick 콜백으로 연결할 수 있다 — 워커는 틱마다 이벤트 id를 보고한다.
 */
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import type { PhaseTransitionAction } from '@flagstorm/shared';
import type { Db } from '../db/client.js';
import { phases } from '../db/schema.js';
import type { PhaseTransitionActor } from '../api/phases.js';
import { isValidPhaseTransition } from '../api/phases.js';

export interface PhaseSchedulerDeps {
  db: Db;
  /**
   * 전이 실행기 — 통상 performPhaseTransition(api/phases.ts)을 AppDeps와
   * 바인딩한다. 시그니처: (eventId, phaseId, action, actor, now?) → 결과.
   */
  performTransition: (
    eventId: string,
    phaseId: string,
    action: PhaseTransitionAction,
    actor: PhaseTransitionActor,
    now?: Date,
  ) => Promise<unknown>;
  /** 테스트 주입용 시계 (미지정 시 실제 시각) */
  now?: () => Date;
  /** 스윕 오류 보고 (기본: 개별 페이즈 실패는 삼키고 errors 카운트 — 스윕 계속) */
  onError?: (
    err: unknown,
    context: { eventId: string; phaseId: string; action: PhaseTransitionAction },
  ) => void;
  /** 틱 관찰 콜백 (time_elapsed 트리거 발동 지점 — §9.6, 선택) */
  onTick?: (info: { eventId: string; now: Date }) => void;
}

/** 스윕 1회의 전이 결과 */
export interface PhaseSchedulerTickResult {
  /** 판정 기준 시각 (ISO) — 주입 시계 */
  now: string;
  /** 수행된 전이 (성공) — 순서: complete 먼저, start 나중 */
  transitions: Array<{
    phaseId: string;
    slug: string;
    action: PhaseTransitionAction;
  }>;
  /** 건너뛴 페이즈 (만기했지만 유효하지 않은 전이 — 재조회 결과 기준) */
  skipped: Array<{ phaseId: string; slug: string; reason: string }>;
  /** 개별 페이즈 실패 수 (onError로 보고됨) */
  errors: number;
}

const DEFAULT_SWEEP_INTERVAL_SEC = 60;

/** 시스템 전이 주체 (스케줄러 워커) */
export const PHASE_SCHEDULER_ACTOR: PhaseTransitionActor = {
  type: 'system',
  name: 'phase-scheduler',
};

export class PhaseSchedulerWorker {
  private readonly deps: PhaseSchedulerDeps;
  private timer: ReturnType<typeof setInterval> | null = null;
  private eventId: string | null = null;

  constructor(deps: PhaseSchedulerDeps) {
    this.deps = deps;
  }

  /** 자동 전이 스윕 시작 — 같은 eventId로 재호출 시 이전 인터벌을 교체한다. */
  start(eventId: string, opts: { sweepIntervalSec?: number } = {}): void {
    this.stop();
    this.eventId = eventId;
    const intervalMs = (opts.sweepIntervalSec ?? DEFAULT_SWEEP_INTERVAL_SEC) * 1000;
    this.timer = setInterval(() => {
      void this.runOnce(eventId).catch(() => {
        /* 스윕 전체 실패는 다음 틱에서 재시도 (개별 페이즈 실패는 이미 onError 보고) */
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  /** 인터벌 정리 — 멱등 (중복 호출 안전). */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 테스트/관찰용: 스윕 1회 수동 실행 (타이머 없이 직접 구동) */
  async runOnce(eventId: string): Promise<PhaseSchedulerTickResult> {
    const now = this.deps.now ? this.deps.now() : new Date();
    this.deps.onTick?.({ eventId, now });

    const result: PhaseSchedulerTickResult = {
      now: now.toISOString(),
      transitions: [],
      skipped: [],
      errors: 0,
    };

    // 만기 판정: complete(active+ended) 먼저, start(upcoming+startLater) 나중
    const dueCompletes = await this.db()
      .select()
      .from(phases)
      .where(
        and(
          eq(phases.eventId, eventId),
          eq(phases.status, 'active'),
          sql`${phases.scheduledEndAt} IS NOT NULL`,
          lte(phases.scheduledEndAt, now),
        ),
      )
      .orderBy(asc(phases.order), asc(phases.slug));
    const dueStarts = await this.db()
      .select()
      .from(phases)
      .where(
        and(
          eq(phases.eventId, eventId),
          eq(phases.status, 'upcoming'),
          sql`${phases.scheduledStartAt} IS NOT NULL`,
          lte(phases.scheduledStartAt, now),
        ),
      )
      .orderBy(asc(phases.order), asc(phases.slug));

    for (const phase of dueCompletes) {
      await this.tryTransition(eventId, phase.id, phase.slug, 'complete', now, result);
    }
    for (const phase of dueStarts) {
      await this.tryTransition(eventId, phase.id, phase.slug, 'start', now, result);
    }
    return result;
  }

  /**
   * 페이즈 1건의 전이를 시도한다. 만기 조회 후 최신 상태를 재조회하여
   * 유효한 전이만 수행한다 (auto-advance 재진입/중복 스윕 안전 — 멱등).
   */
  private async tryTransition(
    eventId: string,
    phaseId: string,
    slug: string,
    action: PhaseTransitionAction,
    now: Date,
    result: PhaseSchedulerTickResult,
  ): Promise<void> {
    try {
      // 재조회: 조회~실행 사이에 상태가 바뀌었을 수 있다 (수동 전이 경합)
      const [fresh] = await this.db()
        .select({ id: phases.id, slug: phases.slug, status: phases.status })
        .from(phases)
        .where(eq(phases.id, phaseId))
        .limit(1);
      if (!fresh) {
        result.skipped.push({ phaseId, slug, reason: 'not_found' });
        return;
      }
      if (!isValidPhaseTransition(fresh.status, action)) {
        result.skipped.push({
          phaseId: fresh.id,
          slug: fresh.slug,
          reason: `invalid_transition:${fresh.status}--${action}`,
        });
        return;
      }
      await this.deps.performTransition(
        eventId,
        fresh.id,
        action,
        PHASE_SCHEDULER_ACTOR,
        now,
      );
      result.transitions.push({ phaseId: fresh.id, slug: fresh.slug, action });
    } catch (err) {
      result.errors += 1;
      this.deps.onError?.(err, { eventId, phaseId, action });
    }
  }

  private db(): Db {
    return this.deps.db;
  }
}