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
  | 'DECAY_APPLY'
  | 'AD_ATTACK_POINT'
  | 'AD_DEFENSE_POINT'
  | 'AD_DOWNTIME_PENALTY'
  | 'KOTH_HOLD'
  | 'KOTH_CAPTURE_BONUS'
  | 'RULE_EFFECT'
  | 'PHASE_BONUS'
  | 'ADMIN_ADJUSTMENT';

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
}

export interface EventConfig {
  teamPlay: 'team' | 'individual' | 'both';
  jeopardy?: JeopardyEventConfig;
  attackDefense?: AttackDefenseEventConfig;
  koth?: KothEventConfig;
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
  | { type: 'notify'; channel: 'feed' | 'announcement'; message: string };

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
  | { type: 'subscribe'; channels: WsChannel[] }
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
  },
  attackDefense: {
    checkIntervalSec: 30,
    defenseRatePerSec: 1,
    attackWeight: 1.0,
    defenseWeight: 1.0,
    restartPolicy: 'unlimited',
    instanceTtl: { idleStopMin: 30, destroyHr: 4 },
  },
  koth: {
    holdRatePerSec: 1,
    captureToken: { enabled: false, ttlSec: 300, bonus: 50 },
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
    })
    .optional(),
  rateLimits: z
    .object({
      submissionsPerMinPerTeam: z.number().int().min(1).max(10000).optional(),
    })
    .optional(),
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
    rateLimits: deepMergeConfig(d.rateLimits, parsed.rateLimits),
  };
}