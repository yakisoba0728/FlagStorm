/**
 * FlagStorm 공유 도메인 계약 (contract-first)
 *
 * server / web 양쪽이 동일 타입을 사용한다. 변경 시 ADR-004(채점 아키텍처)와
 * docs/03-data-model.md 정합성을 유지할 것.
 */
import { z } from 'zod';

// ─────────────────────────────────────────────
// 열거형
// ─────────────────────────────────────────────

export type UserRole = 'player' | 'author' | 'organizer' | 'admin';

export type EventStatus =
  | 'draft'
  | 'published'
  | 'live'
  | 'scoring'
  | 'finished'
  | 'archived';

export const EVENT_STATUS_TRANSITIONS: Record<EventStatus, EventStatus[]> = {
  draft: ['published', 'archived'],
  published: ['live', 'draft', 'archived'],
  live: ['scoring', 'finished'],
  scoring: ['finished'],
  finished: ['archived'],
  archived: [],
};

export type CompetitionMode = 'jeopardy' | 'attack_defense' | 'koth' | 'hybrid' | 'cyber_range' | 'training';

export type ChallengeStatus = 'draft' | 'published' | 'hidden' | 'archived';

export type SubmissionKind = 'flag' | 'attack' | 'defense' | 'hint_purchase' | 'service_action';

export type SubmissionResult = 'pending' | 'correct' | 'incorrect' | 'error';

export type ServiceProtocol = 'http' | 'tcp' | 'udp';

export type ServiceStatus =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'unhealthy'
  | 'stopped_by_user';

export type HillStatus = 'active' | 'paused' | 'retired';

export type InstanceKind = 'challenge_service' | 'ad_service' | 'koth_service' | 'range';

export type InstanceStatus = 'pending' | 'running' | 'stopped' | 'destroyed' | 'error';

export type ProviderKind = 'docker' | 'local';

/** 채점 원장 이벤트 타입 (ADR-004) */
export type ScoringEventType =
  | 'FLAG_SOLVED'
  | 'FIRST_BLOOD'
  | 'SECOND_BLOOD'
  | 'HINT_COST'
  /** FR-J10 — hintRefundPolicy='full'일 때 정답 솔브 시 힌트 비용 환불 */
  | 'HINT_REFUND'
  | 'DECAY_APPLY'
  | 'AD_ATTACK_POINT'
  | 'AD_DEFENSE_POINT'
  | 'AD_DOWNTIME_PENALTY'
  | 'KOTH_HOLD'
  | 'KOTH_CAPTURE_BONUS'
  | 'RULE_EFFECT'
  | 'PHASE_BONUS'
  | 'ADMIN_ADJUSTMENT'
  /** M5 레인지 채점 (FR-C1..C4) — 멱등 키 규약은 RangeScoringEventType 참조 */
  | 'RANGE_OBJECTIVE_POINT'
  | 'RANGE_UPTIME_BONUS'
  | 'RANGE_QUOTA_PENALTY';

export type ScoringSource = 'native' | 'rule' | 'manual' | 'system';

// ─────────────────────────────────────────────
// 설정 타입 (JSONB 스키마 — Zod로 검증)
// ─────────────────────────────────────────────

export type FlagType = 'static' | 'regex' | 'dynamic_hmac';

export interface FlagConfig {
  type: FlagType;
  /** static: 플래그 원문 */
  value?: string;
  /** regex: 유한 엔진, ReDoS 가드 (최대 길이 200) */
  pattern?: string;
  /** dynamic_hmac: 이벤트 시크릿 참조 키 */
  dynamicSecretRef?: string;
}

export interface Hint {
  id: string;
  text: string;
  /** 힌트 공개 시 차감 점수 */
  cost: number;
  revealAt?:
    | { type: 'time'; at: string } // ISO datetime
    | { type: 'manual' };
}

export type DecayType = 'none' | 'linear' | 'step';

export interface DecayConfig {
  type: DecayType;
  /**
   * linear: { pointsPerHour: number } — 문제 공개 후 시간당 감점
   * step:   { stepPoints: number, intervalMin: number } — N분마다 정량 감점
   */
  params?: {
    pointsPerHour?: number;
    stepPoints?: number;
    intervalMin?: number;
  };
}

export type UnlockType = 'immediate' | 'time' | 'category' | 'sequential';

export interface UnlockConfig {
  type: UnlockType;
  /** time: { at: ISO datetime }; category: { categoryId: string, requiresSolved: number } */
  params?: Record<string, unknown>;
}

export interface ChallengeConfig {
  flag: FlagConfig;
  hints: Hint[];
  /** 이벤트 기본값 오버라이드 */
  firstBloodBonus?: number;
  decay?: DecayConfig;
  unlock?: UnlockConfig;
}

export interface HealthCheckConfig {
  type: 'http' | 'tcp';
  /** http: 경로 (기본 /) */
  path?: string;
  /** http: 기대 상태 코드 (기본 200-399) */
  expectStatus?: number;
  /** http: 응답 본문에 포함될 문자열 (선택) */
  expectBody?: string;
  /** tcp: 포트 (기본: 서비스 internal_port) */
  port?: number;
}

export interface ServiceBundle {
  files?: Array<{
    path: string;
    /** 인라인(base64) 또는 참조 키 */
    content?: string;
    contentRef?: string;
    sizeBytes?: number;
  }>;
  service?: {
    image?: string;
    command?: string;
    ports?: Array<{ internal: number; protocol: ServiceProtocol }>;
    healthcheck?: HealthCheckConfig;
    resources?: { cpu?: string; memoryMb?: number; diskMb?: number };
  };
}

export interface JeopardyEventConfig {
  flagNormalization: { trim: boolean; caseInsensitive: boolean };
  firstBloodBonus?: number;
  secondBloodBonus?: number;
  hintDefaultCost?: number;
  decayDefault?: DecayConfig;
  /**
   * FR-J10 힌트 환불 정책 — 'none'(기본): 구매 비용을 문제 풀이 여부와
   * 무관하게 차감. 'full': 문제를 정답으로 풀면 해당 (팀, 문제)의 힌트
   * 비용 합을 HINT_REFUND 원장 이벤트로 환불한다.
   */
  hintRefundPolicy?: 'none' | 'full';
}

export interface AttackDefenseEventConfig {
  checkIntervalSec: number;
  /** 헬스 성공 시 초당 방어 점수 */
  defenseRatePerSec: number;
  attackWeight: number;
  defenseWeight: number;
  /** 옵션: 분당 다운타임 페널티 */
  downtimePenaltyPerMin?: number;
  restartPolicy: 'unlimited' | 'limited' | 'auto';
  maxRestarts?: number;
  instanceTtl: { idleStopMin: number; destroyHr: number };
  /** H-1: 공격 기본 배점 — 이벤트 설정에서 파생 (요청 값 아님, 미지정 시 100) */
  basePointsPerAttack?: number;
  /** FR-A3: 공격 증거(payload) 자동 검증 정규식 (미지정 시 즉시 승인) */
  attackEvidenceRegex?: string;
  /**
   * FR-A11 자사 서비스 공격 정책 — 'reject': 자사 서비스 공격 거부,
   * 'half_points'(기본): 부분 점수. 미지정 시 라우트 기본값(half_points).
   */
  ownServiceFlagPolicy?: 'reject' | 'half_points';
  /** M-2: 공격/재시작 팀당 분당 레이트 리밋 (미지정 시 라우트 기본값) */
  rateLimits?: {
    attacksPerMinPerTeam?: number;
    restartsPerMinPerTeam?: number;
  };
}

export interface KothEventConfig {
  /** 언덕당 초당 홀딩 점수 */
  holdRatePerSec: number;
  captureToken: {
    enabled: boolean;
    ttlSec: number;
    bonus: number;
  };
  rotation?: { enabled: boolean; intervalMin: number };
  /** FR-K8: AFK 홀더 자동 해제 유예 기간(분) — 미지정 시 워커 기본 10분 */
  autoReleaseGraceMin?: number;
  /** M-2: 캡처 팀당 분당 레이트 리밋 (미지정 시 라우트 기본값) */
  rateLimits?: {
    capturesPerMinPerTeam?: number;
  };
}

// ─────────────────────────────────────────────
// M5: Cyber Range (FR-C1..C4) · Training (FR-T1..T5)
// ─────────────────────────────────────────────

/** 레인지 목표 완료 판정 타입 (FR-C1 objectives) */
export type RangeObjectiveCheckType = 'flag' | 'health' | 'manual';

/** 목표 완료 판정 — check 타입별 파라미터 */
export type RangeObjectiveCheck =
  | { type: 'flag' }
  | { type: 'health' }
  | { type: 'manual' };

/** 레인지 목표 — 템플릿 objectives 배열 원소 */
export interface RangeObjective {
  id: string;
  title: string;
  points: number;
  check: RangeObjectiveCheck;
}

/** 노드/집계 쿼터 (FR-C3) — cpu는 docker CPUShares 문자열, diskMb는 advisory */
export interface RangeQuota {
  cpu?: string;
  memoryMb?: number;
  diskMb?: number;
}

/** 토폴로지 노드 — 템플릿 topology 배열 원소 */
export interface RangeNode {
  name: string;
  image?: string;
  command?: string;
  ports?: Array<{ internal: number; protocol: 'http' | 'tcp' | 'udp' }>;
  healthcheck?: {
    type: 'http' | 'tcp';
    path?: string;
    expectStatus?: number;
    expectBody?: string;
    port?: number;
  };
  resources?: RangeQuota;
}

/** 레인지 템플릿 본문 (버전 관리 — FR-C1) */
export interface RangeTemplateBody {
  slug: string;
  name: string;
  description?: string | null;
  topology: RangeNode[];
  quotas: RangeQuota;
  objectives: RangeObjective[];
}

/** 이벤트 설정 cyberRange 섹션 (FR-C3 / plan §3.1.6) */
export interface CyberRangeConfig {
  instanceTtl: { idleStopMin: number; destroyHr: number };
  maxConcurrentEnvironments: number;
  quotas: RangeQuota;
  overrunPolicy: 'restart' | 'destroy' | 'notify';
  scoring: {
    enabled: boolean;
    uptimeBonusPerHour: number;
    quotaPenaltyPoints: number;
  };
}

/**
 * 레인지 채점 이벤트 타입 — ScoringEventType의 RANGE_*= 서브셋.
 * 멱등성 키 규약 (ADR-004, 재시도/리플레이 안전):
 * - RANGE_OBJECTIVE_POINT: `range-obj:{teamId}:{templateId}:{version}:{objectiveId}`
 * - RANGE_UPTIME_BONUS:    `range-up:{teamId}:{windowStartIso}`
 * - RANGE_QUOTA_PENALTY:   `range-pen:{instanceId}:{restartCount}` (음수 delta)
 * 단조성: 3종 중 음수 delta는 RANGE_QUOTA_PENALTY만 지정된다.
 */
export type RangeScoringEventType = Extract<
  ScoringEventType,
  'RANGE_OBJECTIVE_POINT' | 'RANGE_UPTIME_BONUS' | 'RANGE_QUOTA_PENALTY'
>;

/** 레인지 라이프사이클 액션 (FR-C2) */
export type RangeEnvironmentAction =
  | 'start'
  | 'stop'
  | 'reset'
  | 'reset_latest'
  | 'snapshot'
  | 'destroy';

/** GET /events/:slug/range/templates 등 응답 — 템플릿 행 미러 (날짜 ISO) */
export interface RangeTemplateView {
  id: string;
  eventId: string | null;
  slug: string;
  name: string;
  description: string | null;
  version: number;
  topology: RangeNode[];
  quotas: RangeQuota;
  objectives: RangeObjective[];
  status: 'draft' | 'published' | 'archived';
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** GET /range/environments/:id 응답 — 상태 + 엔드포인트 + 목표 진행 */
export interface RangeEnvironmentView {
  instance: {
    id: string;
    eventId: string;
    teamId: string;
    provider: string;
    kind: string;
    status: string;
    endpoint: string | null;
    lastAccessedAt: string | null;
    createdAt: string;
  };
  template: {
    id: string;
    slug: string;
    name: string;
    version: number;
  } | null;
  /** 스냅샷에 고정된 resolved 스펙 (instances.spec_snapshot) */
  specSnapshot: Record<string, unknown> | null;
  /** 목표별 완료 여부 + 점수 (원장 RANGE_OBJECTIVE_POINT 폴드) */
  objectives: Array<{
    id: string;
    title: string;
    points: number;
    completed: boolean;
  }>;
  rangeScore: number;
}

/** 5단 난이도 (FR-T5) */
export type TrainingDifficulty =
  | 'beginner'
  | 'intermediate'
  | 'advanced'
  | 'expert'
  | 'master';

/** 정답 공개 게이팅 정책 (FR-T3 / plan §3.2.3) */
export type SolutionRevealPolicy =
  | { type: 'after_solve' }
  | { type: 'after_attempts'; threshold: number }
  | { type: 'time'; at: string }
  | { type: 'manual' };

/** 학습 경로 내 문제 항목 */
export interface TrainingPathChallenge {
  challengeId: string;
  order: number;
  solutionReveal: SolutionRevealPolicy;
}

/** 경로별 XP 오버라이드 (FR-T5 — 감쇠 없음) */
export interface TrainingXpPolicy {
  solveXp: number;
  revealXp: number;
}

/** 학습 경로 (FR-T3) — events.config.training.paths JSONB 원소 */
export interface TrainingPath {
  slug: string;
  name: string;
  description?: string | null;
  difficulty: TrainingDifficulty;
  challenges: TrainingPathChallenge[];
  xpPolicy?: TrainingXpPolicy;
}

/** 이벤트 설정 training 섹션 (FR-T1..T5 / plan §3.2.5) */
export interface TrainingEventConfig {
  paths: TrainingPath[];
  hintPolicy: 'free' | 'cost_xp';
  xpCurve?: { levelThresholds: number[] };
  excludeFromAggregate: boolean;
  /** 보안 리뷰 M-2: 진행 advance 사용자당 분당 레이트 리밋 (미지정 시 라우트 기본값) */
  rateLimits?: {
    advancesPerMinPerUser?: number;
  };
}

/** 진행률 상태 (FR-T1) */
export type TrainingProgressStatus =
  | 'not_started'
  | 'in_progress'
  | 'solved'
  | 'revealed';

/** 진행률 행 (training_progress 테이블 미러) */
export interface TrainingProgressView {
  userId: string;
  pathSlug: string;
  challengeId: string;
  status: TrainingProgressStatus;
  attempts: number;
  xpAwarded: number;
  revealedAt: string | null;
  updatedAt: string;
}

/** 배지 정의 (badges 테이블 미러) */
export interface BadgeDefinitionView {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  icon: string | null;
  category: string;
  criteria: Record<string, unknown>;
  eventId: string | null;
}

/** 사용자 배지 부여 (user_badges 테이블 미러) */
export interface UserBadgeView {
  userId: string;
  badgeId: string;
  earnedAt: string;
}

/** 레벨 (XP 파생 — 저장 안 함, FR-T5) */
export interface TrainingLevel {
  level: number;
  name: 'Beginner' | 'Intermediate' | 'Advanced' | 'Expert' | 'Master';
  /** 현재 레벨 하한 XP */
  fromXp: number;
  /** 다음 레벨 하한 XP (최대 레벨이면 null) */
  nextXp: number | null;
  /** 다음 레벨까지 진행률 0-100 */
  progressPercent: number;
}

/** GET /training/progress 응답 */
export interface TrainingProgressResponse {
  rows: TrainingProgressView[];
  xpTotal: number;
  level: TrainingLevel;
  badges: UserBadgeView[];
}

/** GET /training/badges 응답 — 카탈로그 + (인증 시) 획득 목록 */
export interface TrainingBadgesResponse {
  badges: BadgeDefinitionView[];
  earned: UserBadgeView[];
}

/** 크로스 모드 집계 전략 (FR-H5, M4 §3.3) */
export type AggregateStrategy = 'sum' | 'weighted' | 'carry_forward' | 'replacement';

/** 하이브리드 이벤트 기본값 (events.config.hybrid JSONB — 스키마 변경 없음) */
export interface HybridEventConfig {
  /** 페이즈 점수 집계 전략 (기본 'sum') */
  aggregateStrategy?: AggregateStrategy;
  /** 페이즈 완료 시 다음 페이즈 자동 시작 (기본 true) */
  autoAdvance?: boolean;
}

export interface EventConfig {
  teamPlay: 'team' | 'individual' | 'both';
  jeopardy?: JeopardyEventConfig;
  attackDefense?: AttackDefenseEventConfig;
  koth?: KothEventConfig;
  /** 하이브리드 모드 기본값 (modes에 'hybrid' 포함 시 사용) */
  hybrid?: HybridEventConfig;
  /** M5 사이버 레인지 (modes에 'cyber_range' 포함 시 사용, FR-C1..C4) */
  cyberRange?: CyberRangeConfig;
  /** M5 트레이닝 (modes에 'training' 포함 시 사용, FR-T1..T5) */
  training?: TrainingEventConfig;
  rateLimits: {
    submissionsPerMinPerTeam: number;
  };
}

// ─────────────────────────────────────────────
// 선언적 채점 규칙 DSL (FR-CU1)
// ─────────────────────────────────────────────

export type RuleTrigger =
  | 'flag_submitted'
  | 'service_check_ok'
  | 'service_check_fail'
  | 'hill_captured'
  | 'hill_released'
  | 'phase_started'
  | 'time_elapsed'
  | 'manual';

export type RuleCondition =
  | { field: 'category'; op: 'eq'; value: string }
  | { field: 'category'; op: 'in'; value: string[] }
  | { field: 'points'; op: 'gte' | 'lte' | 'eq'; value: number }
  | { field: 'tag'; op: 'eq'; value: string }
  | { field: 'team'; op: 'eq'; value: string } // team slug
  | { field: 'timeWindow'; op: 'within'; value: { startMin: number; endMin?: number } } // 이벤트 시작 기준 분
  | { field: 'count'; op: 'gte'; value: number }; // 동일 트리거 누적 횟수

export type RuleEffect =
  | { type: 'add_points'; points: number }
  | { type: 'multiply'; factor: number; applyTo: 'submission' | 'team_total' }
  | { type: 'set_bonus'; bonus: string; points: number }
  | { type: 'decay_apply'; decay: DecayConfig }
  | { type: 'notify'; channel: 'feed' | 'announcement'; message: string }
  /**
   * 재진입 체이닝 (FR-CU5, M4 §3.5.2): 새 트리거 컨텍스트를 만들어 평가기를
   * 재진입시킨다. 채점 이벤트 없음 — 재진입 평가에서 나온 효과만 원장에 기록된다.
   * subjectOverrides는 원래 subject 위에 병합된다.
   */
  | { type: 'emit_trigger'; trigger: RuleTrigger; subjectOverrides?: Record<string, unknown> };

/** 규칙 한계 (FR-CU6, M4 §3.5.3) — 선택적, 미지정 시 무제한 */
export interface RuleLimits {
  /** 트리거(종류×팀)당 최대 발동 횟수 */
  maxActivationsPerTrigger?: number;
  /** 직전 1시간 롤링 윈도우에서 이 규칙이 준 총 점수 상한 (양수 효과 합) */
  maxPointsPerHour?: number;
}

export interface ScoringRule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: RuleTrigger;
  /** 조건 AND 조합 (빈 배열 = 조건 없음) */
  conditions: RuleCondition[];
  effects: RuleEffect[];
  /** 규칙 버전 (변경 시 스냅샷) */
  version: number;
  /**
   * 평가 우선순위 (FR-CU5, M4 §3.5.1) — 기본 0. 높은 것 우선(내림차순),
   * 동률이면 rule id 오름차순으로 결정적 tie-break. 효과의 원장 기록
   * 순서도 이 순서를 따르므로 리플레이 결정성이 보존된다 (ADR-004).
   */
  priority?: number;
  /** 발동 한계 (FR-CU6) — 미지정 시 무제한 */
  limits?: RuleLimits;
}

/**
 * 규칙 평가에서 억제된 발동 기록 (M4 §3.5.2/§3.5.3) — 시뮬레이터 UI가 표시.
 * - cycle: 평가 체인에서 같은 (ruleId, trigger) 쌍이 이미 발동 (재진입 skip)
 * - depth_limit: emit_trigger 재진입이 깊이 상한 초과
 * - max_activations: maxActivationsPerTrigger 초과
 * - max_points_per_hour: maxPointsPerHour 초과
 */
export interface SuppressedRule {
  ruleId: string;
  reason: 'cycle' | 'depth_limit' | 'max_activations' | 'max_points_per_hour';
  detail?: string;
}

// ─────────────────────────────────────────────
// 하이브리드 페이즈 설정 (M4 §3.2 — phases.config JSONB 스키마)
// ─────────────────────────────────────────────

/** 하이브리드 페이즈가 바인딩할 네이티브 모드 (하이브리드는 compose 계층 — 모드가 아님) */
export type PhaseMode = 'jeopardy' | 'attack_defense' | 'koth';

/** 페이즈 상태 머신 (M4 §3.1): upcoming → active → completed, skipped는 선택 */
export type PhaseStatus = 'upcoming' | 'active' | 'completed' | 'skipped';

export interface PhaseScoringConfig {
  /** 이벤트 기본값 오버라이드 (FR-H5) */
  strategy?: AggregateStrategy;
  /** weighted일 때 가중치 (정수 %, 예: 40 = 예선 40%) */
  weight?: number;
  /** 페이즈별 정규화 (FR-H5) — 집계 전 페이즈 점수 변환 */
  normalize?: 'none' | 'percent_of_max';
}

export interface PhaseQualifierConfig {
  /** 상위 N팀 자동 진출 (FR-H5) */
  advanceTopN?: number;
  /** 또는 상위 비율 (0-100) */
  advancePercent?: number;
  /** 최소 점수 조건 (선택, 병행 사용 가능) */
  minPoints?: number;
}

export interface PhaseConfig {
  scoring?: PhaseScoringConfig;
  qualifier?: PhaseQualifierConfig;
  /** 병렬 트랙: 같은 order의 페이즈는 동시에 실행 (FR-H1 최소 지원) */
  track?: string;
  /** 페이즈 시작 보너스 (선택) — PHASE_BONUS 원장 이벤트로 기록 */
  startBonus?: number;
}

// ─────────────────────────────────────────────
// 엔티티
// ─────────────────────────────────────────────

export interface User {
  id: string;
  email: string;
  displayName: string;
  locale: 'ko' | 'en';
  role: UserRole;
  createdAt: string;
}

export interface Team {
  id: string;
  eventId: string;
  slug: string;
  name: string;
  joinCode: string;
  createdBy: string;
  createdAt: string;
  memberCount?: number;
}

export interface Event {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  status: EventStatus;
  modes: CompetitionMode[];
  config: EventConfig;
  scoringRules: ScoringRule[];
  defaultLocale: 'ko' | 'en';
  eventDomain: string | null;
  startsAt: string | null;
  endsAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface Challenge {
  id: string;
  eventId: string;
  slug: string;
  title: string;
  description: string;
  category: string;
  points: number;
  status: ChallengeStatus;
  sortOrder: number;
  config: ChallengeConfig;
  bundle?: ServiceBundle | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** 목록 뷰 파생 필드 */
  solveCount?: number;
  myStatus?: 'unsolved' | 'submitted' | 'solved';
}

export interface Submission {
  id: string;
  eventId: string;
  teamId: string;
  challengeId: string;
  kind: SubmissionKind;
  payload: string;
  idempotencyKey: string;
  result: SubmissionResult;
  pointsAwarded: number;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface ScoringEvent {
  id: number;
  eventId: string;
  teamId: string | null;
  type: ScoringEventType;
  source: ScoringSource;
  pointsDelta: number;
  idempotencyKey: string;
  subject: Record<string, unknown>;
  createdAt: string;
}

export interface Service {
  id: string;
  eventId: string;
  teamId: string;
  name: string;
  protocol: ServiceProtocol;
  internalPort: number;
  publicHost: string | null;
  healthcheck: HealthCheckConfig;
  weights: { attack: number; defense: number };
  status: ServiceStatus;
  lastCheckAt: string | null;
  lastCheckOk: boolean | null;
  restartCount: number;
  createdAt: string;
}

export interface Hill {
  id: string;
  eventId: string;
  name: string;
  description: string | null;
  captureCondition:
    | { type: 'service_healthy'; serviceId: string }
    | { type: 'flag_submit'; challengeId: string };
  holdRatePerSec: number;
  maxOwners: number;
  config: Record<string, unknown>;
  status: HillStatus;
  createdAt: string;
}

export interface HillState {
  hillId: string;
  ownerTeamId: string | null;
  heldSince: string | null;
  capturedCount: number;
  updatedAt: string;
}

export interface Instance {
  id: string;
  eventId: string;
  teamId: string;
  provider: ProviderKind;
  providerRef: string | null;
  kind: InstanceKind;
  refId: string | null;
  status: InstanceStatus;
  lastAccessedAt: string | null;
  createdAt: string;
  destroyedAt: string | null;
}

export interface ScoreSnapshot {
  eventId: string;
  teamId: string;
  total: number;
  breakdown: ScoreBreakdown;
  rank: number | null;
  takenAt: string;
}

export interface ScoreBreakdown {
  jeopardy: number;
  attack: number;
  defense: number;
  koth: number;
  bonus: number;
  penalty: number;
  /** M5 레인지 점수 합 (RANGE_* 이벤트 폴드) — 레인지 채점 활성 이벤트에서만 의미 */
  range?: number;
}

/** 하이브리드 페이즈 엔티티 (phases 테이블 — M4 §4.1) */
export interface Phase {
  id: string;
  eventId: string;
  /** 이벤트 내 유니크 */
  slug: string;
  name: string;
  mode: PhaseMode;
  /** 실행 순서 — 같은 order = 병렬 트랙 (FR-H1 최소 지원) */
  order: number;
  config: PhaseConfig;
  status: PhaseStatus;
  scheduledStartAt: string | null;
  scheduledEndAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * 페이즈 결과 스냅샷 (FR-H6 불변 — 페이즈 종료 시 1회 기록, 이후 UPDATE 금지).
 * 점수 산출 근거는 시간 창 폴드 [startedAt, endedAt] (M4 §3.4).
 */
export interface PhaseSnapshot {
  id: string;
  phaseId: string;
  teamId: string;
  total: number;
  /** 모드별 분해 (페이즈 점수의 구성) */
  breakdown: Record<string, number>;
  rank: number | null;
  advanced: boolean;
  /** 정규화 기준 (관측 최대 팀 점수) — percent_of_max 재현용 */
  phaseMax: number | null;
  takenAt: string;
}

export interface Announcement {
  id: string;
  eventId: string;
  title: string;
  body: string;
  priority: 'info' | 'important' | 'urgent';
  publishedAt: string | null;
  createdBy: string;
}

export interface AuditLogEntry {
  id: number;
  eventId: string | null;
  actor: { type: 'user' | 'system'; id?: string; name?: string };
  action: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  createdAt: string;
}

// ─────────────────────────────────────────────
// API DTO (REST 계약)
// ─────────────────────────────────────────────

export interface RegisterRequest {
  email: string;
  password: string;
  displayName: string;
  locale?: 'ko' | 'en';
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface AuthResponse {
  user: User;
  /** 세션 쿠키와 병행하는 토큰 (API 클라이언트용) */
  token: string;
}

// ── 목록/단건 응답 래핑 DTO (서버 응답 계약 — Stream D client.ts와 공유) ──

/** GET /api/events — {events:[...]} 래핑 */
export interface ListEventsResponse {
  events: Event[];
}

/**
 * GET /api/events/:slug/challenges — {challenges:[...]} 래핑.
 * Challenge 엔티티에 solveCount/myStatus 파생 필드가 이미 있어 동일 형태.
 */
export interface ListChallengesResponse {
  challenges: Challenge[];
}

/** GET /api/events/:slug/teams — {teams:[...]} 래핑 (memberCount 포함) */
export interface ListTeamsResponse {
  teams: Team[];
}

/** GET /api/events/:slug/announcements — {announcements:[...]} 래핑 */
export interface ListAnnouncementsResponse {
  announcements: Announcement[];
}

/** GET /api/auth/me — {user} 래핑 */
export interface MeResponse {
  user: User;
}

/** POST /api/events/:slug/teams/join — {team, member} */
export interface JoinTeamResponse {
  team: Team;
  member: { userId: string; role: 'member' | 'captain'; joinedAt: string };
}

export interface CreateEventRequest {
  slug: string;
  name: string;
  description?: string;
  modes: CompetitionMode[];
  config?: Partial<EventConfig>;
  defaultLocale?: 'ko' | 'en';
  eventDomain?: string;
  startsAt?: string;
  endsAt?: string;
}

export interface CreateChallengeRequest {
  slug: string;
  title: string;
  description: string;
  category: string;
  points: number;
  config?: Partial<ChallengeConfig>;
  bundle?: ServiceBundle;
  status?: ChallengeStatus;
}

export interface SubmitFlagRequest {
  /** 클라이언트 생성 멱등성 키 (재시도 안전) */
  idempotencyKey: string;
  payload: string;
  kind?: SubmissionKind;
  meta?: Record<string, unknown>;
}

export interface SubmitFlagResponse {
  submission: Submission;
  scoringEvents: ScoringEvent[];
  /** 이 제출로 인한 팀 점수 변화 */
  teamScoreAfter: number;
  /** 퍼스트 블러드 여부 */
  firstBlood?: boolean;
}

export interface LeaderboardEntry {
  rank: number;
  teamId: string;
  teamSlug: string;
  teamName: string;
  total: number;
  breakdown: ScoreBreakdown;
}

export interface LeaderboardResponse {
  eventId: string;
  updatedAt: string;
  entries: LeaderboardEntry[];
  /** 내 팀 (인증 시) */
  myTeam?: LeaderboardEntry | null;
}

export interface CreateServiceRequest {
  name: string;
  protocol: ServiceProtocol;
  internalPort: number;
  healthcheck?: Partial<HealthCheckConfig>;
  weights?: { attack?: number; defense?: number };
  bundle?: ServiceBundle;
}

export interface CreateHillRequest {
  name: string;
  description?: string;
  captureCondition: Hill['captureCondition'];
  holdRatePerSec?: number;
  maxOwners?: number;
  config?: Record<string, unknown>;
}

export interface CreateTeamRequest {
  name: string;
}

export interface JoinTeamRequest {
  joinCode: string;
}

export interface UpdateEventStatusRequest {
  status: EventStatus;
}

export interface UpsertScoringRulesRequest {
  rules: ScoringRule[];
}

// ── 하이브리드 페이즈 DTO (M4 §5.1/§5.2) ──

/** GET /api/events/:slug/phases — {phases:[...]} 래핑 */
export interface ListPhasesResponse {
  phases: Phase[];
}

/** POST /api/events/:slug/phases/:phaseId/transition 본문 */
export type PhaseTransitionAction = 'start' | 'complete' | 'skip';

export interface PhaseTransitionRequest {
  action: PhaseTransitionAction;
}

/** 페이즈 전이 응답 — 공지 자동 생성(FR-H3) + phase_started 규칙 발동(M4 §3.5.5) */
export interface PhaseTransitionResponse {
  phase: Phase;
  announcement?: Announcement;
  firedTriggers: string[];
}

/** GET /api/events/:slug/phases/:phaseId/snapshots — {snapshots:[...]} 래핑 */
export interface ListPhaseSnapshotsResponse {
  snapshots: PhaseSnapshot[];
}

/**
 * POST /api/events/:slug/rules/simulate 본문 (FR-CU4 규칙 시뮬레이터).
 * rules 생략 시 이벤트의 현재 규칙 사용. 순수 평가 — 영속화 없음.
 */
export interface RuleSimulateRequest {
  rules?: ScoringRule[];
  trigger: RuleTrigger;
  subject: Record<string, unknown>;
  context?: Record<string, unknown>;
}

/** 시뮬레이터 응답의 예상 채점 이벤트 (원장 미기록 — 초안 형태) */
export interface SimulatedScoringEvent {
  eventId: string;
  teamId: string | null;
  type: ScoringEventType;
  source: ScoringSource;
  pointsDelta: number;
  idempotencyKey: string;
  subject: Record<string, unknown>;
}

/** 시뮬레이터 응답 — 예상 이벤트/알림/억제 목록 (원장 미기록) */
export interface RuleSimulateResponse {
  events: SimulatedScoringEvent[];
  notifications: Array<{ channel: 'feed' | 'announcement'; message: string }>;
  suppressed: SuppressedRule[];
}

export interface ExportResponse {
  schemaVersion: number;
  exportedAt: string;
  event: Event;
  challenges: Challenge[];
  teams: Array<Team & { members: Array<{ user: Pick<User, 'id' | 'displayName' | 'email'> }> }>;
  scoringEvents: ScoringEvent[];
  submissions: Submission[];
  services: Service[];
  hills: Hill[];
}

// ─────────────────────────────────────────────
// WebSocket 메시지 계약 (FR-R1/R2)
// ─────────────────────────────────────────────

export type WsClientMessage =
  | {
      type: 'subscribe';
      channels: WsChannel[];
      /**
       * FR-R2 재연결 갭 충전 — 이 seq 이상(`seq >= fromSeq`)의 피드 항목 재생
       * 요청 (클라이언트 계약: lastSeenSeq + 1 = 클라이언트가 요청하는 첫 seq).
       * 미지정 시 현행 스냅샷 동작. 재생은 최근 항목으로 게이트된다(서버 상한).
       */
      fromSeq?: number;
    }
  | { type: 'unsubscribe'; channels: WsChannel[] }
  | { type: 'submit'; requestId: string; submission: SubmitFlagRequest; challengeSlug: string };

export type WsChannel =
  | { kind: 'leaderboard'; eventSlug: string }
  | { kind: 'feed'; eventSlug: string }
  | { kind: 'team'; teamSlug: string }
  | { kind: 'admin'; eventSlug: string };

export interface WsLeaderboardMessage {
  type: 'leaderboard';
  seq: number;
  eventSlug: string;
  entries: LeaderboardEntry[];
  /** 페이즈별 리더보드 갱신 시 해당 페이즈 ID (통합 리더보드는 생략) — M4 §5.3 */
  phaseId?: string;
}

export interface WsFeedItem {
  id: string;
  at: string;
  kind: 'flag_solved' | 'attack' | 'defense' | 'hint' | 'system';
  text: string; // 로케일 독립 원문 (클라이언트에서 포맷)
  teamSlug?: string;
  challengeSlug?: string;
  points?: number;
}

export interface WsFeedMessage {
  type: 'feed';
  seq: number;
  eventSlug: string;
  item: WsFeedItem;
}

export interface WsAnnouncementMessage {
  type: 'announcement';
  eventSlug: string;
  announcement: Announcement;
}

export interface WsInstanceMessage {
  type: 'instance';
  eventSlug: string;
  teamSlug: string;
  instance: Instance;
}

export interface WsAckMessage {
  type: 'ack';
  requestId: string;
  ok: boolean;
  submission?: Submission;
  error?: { code: string; message: string };
}

export type WsServerMessage =
  | WsLeaderboardMessage
  | WsFeedMessage
  | WsAnnouncementMessage
  | WsInstanceMessage
  | WsAckMessage
  | { type: 'error'; message: string };

// ─────────────────────────────────────────────
// 헬퍼 상수
// ─────────────────────────────────────────────

export const DEFAULT_EVENT_CONFIG: EventConfig = {
  teamPlay: 'team',
  jeopardy: {
    flagNormalization: { trim: true, caseInsensitive: false },
    hintDefaultCost: 0,
    decayDefault: { type: 'none' },
    hintRefundPolicy: 'none',
  },
  attackDefense: {
    checkIntervalSec: 30,
    defenseRatePerSec: 1,
    attackWeight: 1.0,
    defenseWeight: 1.0,
    restartPolicy: 'unlimited',
    instanceTtl: { idleStopMin: 30, destroyHr: 4 },
    ownServiceFlagPolicy: 'half_points',
  },
  koth: {
    holdRatePerSec: 1,
    captureToken: { enabled: false, ttlSec: 300, bonus: 50 },
  },
  hybrid: {
    aggregateStrategy: 'sum',
    autoAdvance: true,
  },
  // M5 기본값 — engines/cyberRange.ts DEFAULT_CYBER_RANGE_CONFIG,
  // engines/training.ts DEFAULT_TRAINING_CONFIG와 동일 (단일 진실 원천 유지)
  cyberRange: {
    instanceTtl: { idleStopMin: 60, destroyHr: 12 },
    maxConcurrentEnvironments: 1,
    quotas: { cpu: '1', memoryMb: 512, diskMb: 1024 },
    overrunPolicy: 'restart',
    scoring: { enabled: true, uptimeBonusPerHour: 10, quotaPenaltyPoints: 5 },
  },
  training: {
    paths: [],
    hintPolicy: 'free',
    excludeFromAggregate: true,
  },
  rateLimits: { submissionsPerMinPerTeam: 60 },
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 프로토타입 오염 위험 키 (보안 검토 픽스) */
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 재귀적 deep merge — 부분 override의 중첩 필드가 누락되어도
 * 기본값의 필수 하위 필드가 유실되지 않는다 (보안 검토 픽스: fail-open 방지).
 * - 반환값은 항상 새 객체(structuredClone 기반) — 기본값과 alias 금지.
 * - __proto__/constructor/prototype 키는 무시 (프로토타입 오염 방지).
 * - 배열은 치환(병합 아님) — 설정 객체에서 배열은 원자적으로 취급.
 */
export function deepMergeConfig<T>(base: T, override?: DeepPartial<T>): T {
  const result = structuredClone(base) as Record<string, unknown>;
  if (override === undefined || override === null) return result as T;
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (value === undefined) continue;
    const baseVal = result[key];
    if (isPlainObject(baseVal) && isPlainObject(value)) {
      result[key] = deepMergeConfig(baseVal, value as Partial<Record<string, unknown>>);
    } else {
      result[key] = structuredClone(value);
    }
  }
  return result as T;
}

/**
 * 중첩 객체까지 부분 지정 가능 — API 입력(부분 설정 override)에 사용.
 * `extends object | undefined`로 선택적 필드(undefined union)를 처리한다.
 */
export type DeepPartial<T> = {
  [P in keyof T]?: T[P] extends object | undefined
    ? DeepPartial<Exclude<T[P], undefined>>
    : T[P];
};

// ── 런타임 검증 스키마 (보안 검토 픽스: 컴파일 타임 타입은 JSON 입력에서 소거되므로
//    API 경계에서 값 범위/열거형을 zod로 강제한다) ─────────────────────────

export const decayConfigSchema = z.object({
  type: z.enum(['none', 'linear', 'step']),
  params: z
    .object({
      pointsPerHour: z.number().int().min(1).max(100000).optional(),
      stepPoints: z.number().int().min(1).max(100000).optional(),
      intervalMin: z.number().int().min(1).max(1440).optional(),
    })
    .optional(),
});

// ── M5: Cyber Range / Training 입력 Zod 스키마 (plan §3.1.6/§3.2.5) ──────
// 이벤트 경로의 런타임 검증 (NFR-6) — 컴파일 타임 타입은 JSON 입력에서
// 소거되므로 API 경계에서 값 범위/열거형을 강제한다. 제네릭 설정 검증용이며,
// 라우트 본문 검증 스키마는 engines/cyberRange.ts, engines/training.ts가
// 소유한다 (제약치는 미러링 — 변경 시 동기화).

/** 정답 공개 게이팅 입력 스키마 (FR-T3) */
export const solutionRevealPolicyInputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('after_solve') }),
  z.object({
    type: z.literal('after_attempts'),
    threshold: z.number().int().min(1).max(1000),
  }),
  z.object({ type: z.literal('time'), at: z.string().datetime() }),
  z.object({ type: z.literal('manual') }),
]);

/** 학습 경로 입력 스키마 (FR-T3) — events.config.training.paths 원소 */
export const trainingPathInputSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'slug must be lowercase alphanumeric with dashes'),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullish(),
  difficulty: z.enum(['beginner', 'intermediate', 'advanced', 'expert', 'master']),
  challenges: z
    .array(
      z.object({
        challengeId: z.string().uuid(),
        order: z.number().int().min(1).max(1000),
        solutionReveal: solutionRevealPolicyInputSchema,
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

/** 노드/집계 쿼터 입력 스키마 (FR-C3) — cpu는 docker CPUShares 문자열 */
export const rangeQuotaInputSchema = z.object({
  cpu: z.string().min(1).max(20).optional(),
  memoryMb: z.number().int().positive().max(1048576).optional(),
  diskMb: z.number().int().positive().max(10485760).optional(),
});

export const eventConfigInputSchema = z.object({
  teamPlay: z.enum(['team', 'individual', 'both']).optional(),
  jeopardy: z
    .object({
      flagNormalization: z
        .object({ trim: z.boolean(), caseInsensitive: z.boolean() })
        .partial()
        .optional(),
      firstBloodBonus: z.number().int().min(0).max(100000).optional(),
      secondBloodBonus: z.number().int().min(0).max(100000).optional(),
      hintDefaultCost: z.number().int().min(0).max(100000).optional(),
      decayDefault: decayConfigSchema.optional(),
      hintRefundPolicy: z.enum(['none', 'full']).optional(),
    })
    .optional(),
  attackDefense: z
    .object({
      checkIntervalSec: z.number().int().min(5).max(3600).optional(),
      defenseRatePerSec: z.number().int().min(1).max(10000).optional(),
      attackWeight: z.number().positive().max(100).optional(),
      defenseWeight: z.number().positive().max(100).optional(),
      downtimePenaltyPerMin: z.number().int().min(0).max(10000).optional(),
      restartPolicy: z.enum(['unlimited', 'limited', 'auto']).optional(),
      maxRestarts: z.number().int().min(1).max(1000).optional(),
      instanceTtl: z
        .object({
          idleStopMin: z.number().int().min(1).max(1440).optional(),
          destroyHr: z.number().int().min(1).max(168).optional(),
        })
        .optional(),
      // M2 공격 채점 확장 (H-1/Finding 4) — 공격 배점/증거 검증/레이트 리밋
      basePointsPerAttack: z.number().int().min(1).max(100000).optional(),
      attackEvidenceRegex: z.string().min(1).max(500).optional(),
      // FR-A11 — 자사 서비스 공격 정책 (미지정 시 라우트 기본값 half_points)
      ownServiceFlagPolicy: z
        .enum(['reject', 'half_points'])
        .optional(),
      rateLimits: z
        .object({
          attacksPerMinPerTeam: z.number().int().min(1).max(10000).optional(),
          restartsPerMinPerTeam: z.number().int().min(1).max(10000).optional(),
        })
        .optional(),
    })
    .optional(),
  koth: z
    .object({
      holdRatePerSec: z.number().int().min(1).max(10000).optional(),
      captureToken: z
        .object({
          enabled: z.boolean().optional(),
          ttlSec: z.number().int().min(10).max(86400).optional(),
          bonus: z.number().int().min(0).max(100000).optional(),
        })
        .optional(),
      rotation: z
        .object({
          enabled: z.boolean().optional(),
          intervalMin: z.number().int().min(1).max(10080).optional(),
        })
        .optional(),
      // M3 확장 (FR-K8/M-2) — 자동 해제 유예/캡처 레이트 리밋
      autoReleaseGraceMin: z.number().int().min(1).max(1440).optional(),
      rateLimits: z
        .object({
          capturesPerMinPerTeam: z.number().int().min(1).max(10000).optional(),
        })
        .optional(),
    })
    .optional(),
  hybrid: z
    .object({
      aggregateStrategy: z
        .enum(['sum', 'weighted', 'carry_forward', 'replacement'])
        .optional(),
      autoAdvance: z.boolean().optional(),
    })
    .optional(),
  // M5 Cyber Range (FR-C1..C4) — 부분 지정 허용, 기본값은 DEFAULT_EVENT_CONFIG
  cyberRange: z
    .object({
      instanceTtl: z
        .object({
          idleStopMin: z.number().int().min(1).max(1440).optional(),
          destroyHr: z.number().int().min(1).max(168).optional(),
        })
        .optional(),
      maxConcurrentEnvironments: z.number().int().min(1).max(1000).optional(),
      quotas: rangeQuotaInputSchema.optional(),
      overrunPolicy: z.enum(['restart', 'destroy', 'notify']).optional(),
      scoring: z
        .object({
          enabled: z.boolean().optional(),
          uptimeBonusPerHour: z.number().int().min(0).max(100000).optional(),
          quotaPenaltyPoints: z.number().int().min(0).max(100000).optional(),
        })
        .optional(),
    })
    .optional(),
  // M5 Training (FR-T1..T5) — 경로는 이벤트 콘텐츠이므로 설정 내 저장
  training: z
    .object({
      paths: z.array(trainingPathInputSchema).max(200).optional(),
      hintPolicy: z.enum(['free', 'cost_xp']).optional(),
      xpCurve: z
        .object({
          levelThresholds: z
            .array(z.number().int().min(0).max(10000000))
            .min(1)
            .max(20)
            .optional(),
        })
        .optional(),
      excludeFromAggregate: z.boolean().optional(),
      // 보안 리뷰 M-2: 진행 advance 사용자당 분당 레이트 리밋 오버라이드
      rateLimits: z
        .object({
          advancesPerMinPerUser: z.number().int().positive().max(10000).optional(),
        })
        .optional(),
    })
    .optional(),
  rateLimits: z
    .object({
      submissionsPerMinPerTeam: z.number().int().min(1).max(10000).optional(),
    })
    .optional(),
});

// ── M4: 규칙 DSL / 페이즈 설정 Zod 입력 스키마 ────────────────────────────
// 이벤트 경로의 런타임 검증 (NFR-6) — 컴파일 타임 타입은 JSON 입력에서
// 소거되므로 API 경계에서 값 범위/열거형을 강제한다.

export const ruleLimitsSchema = z.object({
  maxActivationsPerTrigger: z.number().int().min(1).max(100000).optional(),
  maxPointsPerHour: z.number().int().min(0).max(10000000).optional(),
});

export const ruleConditionSchema = z.union([
  z.object({
    field: z.literal('category'),
    op: z.enum(['eq', 'in']),
    value: z.union([z.string(), z.array(z.string())]),
  }),
  z.object({
    field: z.literal('points'),
    op: z.enum(['gte', 'lte', 'eq']),
    value: z.number(),
  }),
  z.object({
    field: z.literal('tag'),
    op: z.literal('eq'),
    value: z.string(),
  }),
  z.object({
    field: z.literal('team'),
    op: z.literal('eq'),
    value: z.string(),
  }),
  z.object({
    field: z.literal('timeWindow'),
    op: z.literal('within'),
    value: z.object({
      startMin: z.number().int().min(0),
      endMin: z.number().int().min(0).optional(),
    }),
  }),
  z.object({
    field: z.literal('count'),
    op: z.literal('gte'),
    value: z.number().int().min(0),
  }),
]);

export const ruleEffectSchema = z.union([
  z.object({ type: z.literal('add_points'), points: z.number().int() }),
  z.object({
    type: z.literal('multiply'),
    factor: z.number().positive(),
    applyTo: z.enum(['submission', 'team_total']),
  }),
  z.object({
    type: z.literal('set_bonus'),
    bonus: z.string().min(1),
    points: z.number().int(),
  }),
  z.object({ type: z.literal('decay_apply'), decay: decayConfigSchema }),
  z.object({
    type: z.literal('notify'),
    channel: z.enum(['feed', 'announcement']),
    message: z.string(),
  }),
  z.object({
    type: z.literal('emit_trigger'),
    trigger: z.enum([
      'flag_submitted',
      'service_check_ok',
      'service_check_fail',
      'hill_captured',
      'hill_released',
      'phase_started',
      'time_elapsed',
      'manual',
    ]),
    subjectOverrides: z.record(z.string(), z.unknown()).optional(),
  }),
]);

/** 확장된 채점 규칙 입력 스키마 (priority/limits/emit_trigger 포함 — M4 §4.3) */
export const scoringRuleInputSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  enabled: z.boolean(),
  trigger: z.enum([
    'flag_submitted',
    'service_check_ok',
    'service_check_fail',
    'hill_captured',
    'hill_released',
    'phase_started',
    'time_elapsed',
    'manual',
  ]),
  conditions: z.array(ruleConditionSchema),
  effects: z.array(ruleEffectSchema),
  version: z.number().int().min(1),
  priority: z.number().int().min(0).max(1000).optional(),
  limits: ruleLimitsSchema.optional(),
});

export const phaseScoringConfigSchema = z.object({
  strategy: z.enum(['sum', 'weighted', 'carry_forward', 'replacement']).optional(),
  /** 정수 % (예: 40 = 예선 40%) — M4 §3.2 검증 규칙 */
  weight: z.number().int().min(1).max(1000).optional(),
  normalize: z.enum(['none', 'percent_of_max']).optional(),
});

export const phaseQualifierConfigSchema = z.object({
  advanceTopN: z.number().int().min(1).optional(),
  advancePercent: z.number().int().min(1).max(100).optional(),
  minPoints: z.number().int().optional(),
});

/** 페이즈 설정 (phases.config JSONB) 검증 스키마 — M4 §3.2 */
export const phaseConfigSchema = z.object({
  scoring: phaseScoringConfigSchema.optional(),
  qualifier: phaseQualifierConfigSchema.optional(),
  track: z.string().min(1).max(100).optional(),
  startBonus: z.number().int().optional(),
});

/**
 * 이벤트 설정 병합 — 입력을 zod로 런타임 검증(범위/열거형)한 뒤
 * 기본값과 deep merge한다. 반환값은 DEFAULT_EVENT_CONFIG와 alias하지 않는다.
 */
export function mergeEventConfig(partial?: DeepPartial<EventConfig>): EventConfig {
  const parsed = eventConfigInputSchema.parse(partial ?? {}) as DeepPartial<EventConfig>;
  const d = DEFAULT_EVENT_CONFIG;
  return {
    ...structuredClone(d),
    ...parsed,
    jeopardy: deepMergeConfig(d.jeopardy!, parsed.jeopardy),
    attackDefense: deepMergeConfig(d.attackDefense!, parsed.attackDefense),
    koth: deepMergeConfig(d.koth!, parsed.koth),
    hybrid: deepMergeConfig(d.hybrid!, parsed.hybrid),
    cyberRange: deepMergeConfig(d.cyberRange!, parsed.cyberRange),
    training: deepMergeConfig(d.training!, parsed.training),
    rateLimits: deepMergeConfig(d.rateLimits, parsed.rateLimits),
  };
}