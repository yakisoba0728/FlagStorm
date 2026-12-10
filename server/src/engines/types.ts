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
  SuppressedRule,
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
  /**
   * 억제된 발동 기록 (M4 §3.5.2/§3.5.3) — 사이클/깊이 상한/한계 초과.
   * evaluateRules는 항상 채워 반환한다 (선택 필드인 이유는 외부 구현체의
   * 하위 호환 — RulesEvaluator 계약 소비자는 빈 배열로 취급해도 된다).
   */
  suppressed?: SuppressedRule[];
}

/**
 * 규칙 한계 검사 상태 (FR-CU6, M4 §3.5.3) — 호출자(API/워커 계층)가 주입한다.
 *
 * 진실 원천은 원장(scoring_events WHERE source='rule' 집계)이며 Redis는
 * 캐시뿐이다 — Redis 유실 시 원장 재집계로 복원 (ADR-004 리플레이 원칙).
 * evaluateRules는 이 객체를 읽기만 한다 (순수 함수 유지 — 변경 금지).
 * 같은 트리거 인스턴스 재평가 시 결정적 키로 중복 카운트를 방지한다.
 */
export interface RuleUsageState {
  /** key: `{ruleId}:{trigger}:{teamId}` → 발동 횟수 */
  activations: Record<string, number>;
  /** key: ruleId → 직전 1시간 규칙 효과 점수 합 (양수 효과) */
  pointsLastHour: Record<string, number>;
}

/** 규칙 트리거 컨텍스트 */
export interface RuleTriggerContext {
  trigger: RuleTrigger;
  /** 트리거에 딸린 도메인 데이터 (category, points, teamSlug 등) */
  subject: Record<string, unknown>;
  /** 추가 컨텍스트 (이벤트 시작 시각 등) */
  context?: Record<string, unknown>;
}