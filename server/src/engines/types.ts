/**
 * 채점 엔진 계약 — 모드별 네이티브 엔진 + 선언적 규칙 오버레이 (ADR-004).
 * Stream B가 Jeopardy/규칙 엔진을 구현하고, M2/M3에서 A&D/KoTH 엔진이 같은
 * 인터페이스로 추가된다. Stream A(API)는 이 계약으로 소비한다.
 */
import type {
  ScoringRule,
  RuleTrigger,
  ChallengeConfig,
  EventConfig,
  ScoreBreakdown,
} from '@flagstorm/shared';
import type { ScoringEventDraft } from '../ledger/types.js';

/** 모든 모드 엔진의 공통 인터페이스 (M2 A&D, M3 KoTH가 구현) */
export interface ScoringEngine {
  readonly mode: 'jeopardy' | 'attack_defense' | 'koth';
  /**
   * 도메인 이벤트를 처리하고 채점 이벤트 초안 목록을 반환한다.
   * 부수효과 없음 (순수 계산) — 영속화는 호출자(API 계층)의 책임.
   */
  process(input: EngineInput): Promise<ScoringEventDraft[]>;
}

export interface EngineInput {
  event: {
    id: string;
    slug: string;
    config: EventConfig;
    scoringRules: ScoringRule[];
    startsAt: Date | null;
  };
  team: { id: string; slug: string } | null;
  challenge?: {
    id: string;
    slug: string;
    points: number;
    category: string;
    config: ChallengeConfig;
    createdAt: Date;
  } | null;
  /** 모드별 컨텍스트: 제출, 서비스, 언덕, 헬스체크 결과 등 */
  context: Record<string, unknown>;
}

/** Jeopardy 엔진 전용 입력 (Stream B 구현) */
export interface JeopardySolveInput {
  event: EngineInput['event'];
  team: { id: string; slug: string };
  challenge: EngineInput['challenge'];
  submissionId: string;
  /** 이 팀이 이 문제를 처음 풀었는지 (퍼스트 블러드 판정) */
  isFirstSolveForTeam: boolean;
  /** 문제의 첫 풀이 여부 (전체 기준 퍼스트 블러드) */
  isFirstBloodOverall: boolean;
  now: Date;
  /** 이벤트 시크릿 (dynamic_hmac 플래그 검증용) */
  eventSecret: string;
}

/** 규칙 오버레이 평가 결과 */
export interface RuleEvaluationResult {
  events: ScoringEventDraft[];
  notifications: Array<{ channel: 'feed' | 'announcement'; message: string }>;
}

/** 규칙 트리거 컨텍스트 */
export interface RuleTriggerContext {
  trigger: RuleTrigger;
  /** 트리거에 딸린 도메인 데이터 (category, points, teamSlug 등) */
  subject: Record<string, unknown>;
  /** 추가 컨텍스트 (이벤트 시작 시각 등) */
  context?: Record<string, unknown>;
}