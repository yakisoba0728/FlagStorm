/**
 * 채점 원장(ledger) 계약 — ADR-004.
 * Stream B가 구현하고, Stream A(API)가 소비한다.
 */
import type { ScoringEventType, ScoringSource, ScoreBreakdown } from '@flagstorm/shared';

/** append 시점의 채점 이벤트 초안 (멱등성 키 필수) */
export interface ScoringEventDraft {
  eventId: string;
  teamId: string | null;
  type: ScoringEventType;
  source: ScoringSource;
  pointsDelta: number;
  /** 결정적 키 — 재시도/리플레이 안전. 예: `flag:{teamId}:{challengeId}` */
  idempotencyKey: string;
  subject: Record<string, unknown>;
}

/** 순수 폴드 입력 (DB 없이 단위 테스트 가능) */
export interface FoldableEvent {
  type: ScoringEventType;
  pointsDelta: number;
}

/**
 * 이벤트 목록을 점수 분해로 폴드하는 순수 함수.
 * 불변식: total = jeopardy + attack + defense + koth + bonus + penalty
 * (각 타입의 매핑은 구현체 주석 참조)
 */
export type FoldFn = (events: FoldableEvent[]) => ScoreBreakdown;