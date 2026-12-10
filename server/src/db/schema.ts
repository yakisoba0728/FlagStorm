/**
 * FlagStorm Drizzle 스키마 — docs/03-data-model.md 의 직접 변환.
 * 모든 구현 스트림이 이 스키마를 공유 계약으로 사용한다 (변경 시 데이터 모델 문서 갱신).
 */
import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  integer,
  bigint,
  boolean,
  timestamp,
  jsonb,
  pgEnum,
  uniqueIndex,
  index,
  serial,
  primaryKey,
} from 'drizzle-orm/pg-core';

// ── 열거형 ─────────────────────────────────────────────

export const userRoleEnum = pgEnum('user_role', [
  'player',
  'author',
  'organizer',
  'admin',
]);

export const eventStatusEnum = pgEnum('event_status', [
  'draft',
  'published',
  'live',
  'scoring',
  'finished',
  'archived',
]);

export const challengeStatusEnum = pgEnum('challenge_status', [
  'draft',
  'published',
  'hidden',
  'archived',
]);

export const submissionKindEnum = pgEnum('submission_kind', [
  'flag',
  'attack',
  'defense',
  'hint_purchase',
  'service_action',
]);

export const submissionResultEnum = pgEnum('submission_result', [
  'pending',
  'correct',
  'incorrect',
  'error',
]);

export const serviceProtocolEnum = pgEnum('service_protocol', [
  'http',
  'tcp',
  'udp',
]);

export const serviceStatusEnum = pgEnum('service_status', [
  'stopped',
  'starting',
  'running',
  'unhealthy',
  'stopped_by_user',
]);

export const hillStatusEnum = pgEnum('hill_status', [
  'active',
  'paused',
  'retired',
]);

export const instanceKindEnum = pgEnum('instance_kind', [
  'challenge_service',
  'ad_service',
  'koth_service',
  'range',
]);

export const instanceStatusEnum = pgEnum('instance_status', [
  'pending',
  'running',
  'stopped',
  'destroyed',
  'error',
]);

export const providerKindEnum = pgEnum('provider_kind', ['docker', 'local']);

export const scoringSourceEnum = pgEnum('scoring_source', [
  'native',
  'rule',
  'manual',
  'system',
]);

export const announcementPriorityEnum = pgEnum('announcement_priority', [
  'info',
  'important',
  'urgent',
]);

/** 하이브리드 페이즈 상태 머신 (M4 §3.1/§4.1) */
export const phaseStatusEnum = pgEnum('phase_status', [
  'upcoming',
  'active',
  'completed',
  'skipped',
]);

// ── 테이블 ─────────────────────────────────────────────

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    displayName: text('display_name').notNull(),
    locale: text('locale').notNull().default('ko'),
    role: userRoleEnum('role').notNull().default('player'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('users_email_uid').on(t.email)],
);

export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    status: eventStatusEnum('status').notNull().default('draft'),
    modes: text('modes').array().notNull(),
    config: jsonb('config').notNull(),
    scoringRules: jsonb('scoring_rules').notNull().default([]),
    defaultLocale: text('default_locale').notNull().default('ko'),
    eventDomain: text('event_domain'),
    startsAt: timestamp('starts_at', { withTimezone: true }),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('events_slug_uid').on(t.slug),
    // FK 인덱스 (무결성 M1) — created_by 조인/cascade 조회용
    index('events_created_by_idx').on(t.createdBy),
  ],
);

export const teams = pgTable(
  'teams',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    joinCode: text('join_code').notNull(),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('teams_event_slug_uid').on(t.eventId, t.slug),
    uniqueIndex('teams_join_code_uid').on(t.joinCode),
    index('teams_event_idx').on(t.eventId),
    // FK 인덱스 (무결성 M1)
    index('teams_created_by_idx').on(t.createdBy),
  ],
);

export const teamMembers = pgTable(
  'team_members',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('member'), // member | captain
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('team_members_pk').on(t.teamId, t.userId),
    index('team_members_user_idx').on(t.userId),
  ],
);

export const challenges = pgTable(
  'challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    category: text('category').notNull(),
    points: integer('points').notNull().default(100),
    status: challengeStatusEnum('status').notNull().default('draft'),
    sortOrder: integer('sort_order').notNull().default(0),
    config: jsonb('config').notNull(),
    bundle: jsonb('bundle'),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('challenges_event_slug_uid').on(t.eventId, t.slug),
    index('challenges_event_idx').on(t.eventId),
    // FK 인덱스 (무결성 M1)
    index('challenges_created_by_idx').on(t.createdBy),
  ],
);

export const submissions = pgTable(
  'submissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    challengeId: uuid('challenge_id')
      .notNull()
      .references(() => challenges.id, { onDelete: 'cascade' }),
    kind: submissionKindEnum('kind').notNull().default('flag'),
    payload: text('payload').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    result: submissionResultEnum('result').notNull().default('pending'),
    pointsAwarded: integer('points_awarded').notNull().default(0),
    meta: jsonb('meta').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('submissions_idempotency_uid').on(t.teamId, t.challengeId, t.idempotencyKey),
    index('submissions_team_idx').on(t.teamId),
    index('submissions_challenge_idx').on(t.challengeId),
    // FK 인덱스 (무결성 M1 / 성능 H-5) — 이벤트 스코프 제출 조회·cascade용
    index('submissions_event_idx').on(t.eventId),
    // 문제당 성공 채점 1회 (FR-J8) — DB 수준 강제 (앱 계층 경합과 무관하게 불변식 보존)
    uniqueIndex('submissions_one_correct_uid')
      .on(t.teamId, t.challengeId)
      .where(sql`${t.result} = 'correct' AND ${t.kind} = 'flag'`),
  ],
);

/**
 * 채점 원장 — append-only (ADR-004). UPDATE/DELETE는 앱 계층에서 금지.
 * FK는 'restrict': 부모(이벤트/팀) 하드 삭제 시 원장 보존이 깨지지 않도록 강제.
 * 이벤트/팀은 하드 삭제 대신 상태 머신(archived)으로 소프트 삭제한다 (문서 §3.5).
 */
export const scoringEvents = pgTable(
  'scoring_events',
  {
    id: serial('id').primaryKey(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'restrict' }),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    type: text('type').notNull(), // ScoringEventType (shared)
    source: scoringSourceEnum('source').notNull(),
    pointsDelta: integer('points_delta').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    subject: jsonb('subject').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('scoring_events_idem_uid').on(t.idempotencyKey),
    index('scoring_events_event_idx').on(t.eventId, t.id),
    index('scoring_events_team_idx').on(t.teamId),
    // 성능 H-5: teamTotal SUM (WHERE event_id AND team_id) 및 페이즈 리더보드
    // 시간창 쿼리 (WHERE event_id AND created_at 범위) — 이벤트 전체 스캔 방지
    index('scoring_events_event_team_idx').on(t.eventId, t.teamId),
    index('scoring_events_event_created_idx').on(t.eventId, t.createdAt),
  ],
);

export const services = pgTable(
  'services',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    protocol: serviceProtocolEnum('protocol').notNull(),
    internalPort: integer('internal_port').notNull(),
    publicHost: text('public_host'),
    healthcheck: jsonb('healthcheck').notNull(),
    weights: jsonb('weights').notNull().default({ attack: 1, defense: 1 }),
    status: serviceStatusEnum('status').notNull().default('stopped'),
    lastCheckAt: timestamp('last_check_at', { withTimezone: true }),
    lastCheckOk: boolean('last_check_ok'),
    restartCount: integer('restart_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('services_team_name_uid').on(t.teamId, t.name),
    index('services_event_idx').on(t.eventId),
  ],
);

export const hills = pgTable(
  'hills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    captureCondition: jsonb('capture_condition').notNull(),
    holdRatePerSec: integer('hold_rate_per_sec').notNull().default(1),
    maxOwners: integer('max_owners').notNull().default(1),
    config: jsonb('config').notNull().default({}),
    status: hillStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('hills_event_name_uid').on(t.eventId, t.name),
    index('hills_event_idx').on(t.eventId),
  ],
);

export const hillStates = pgTable(
  'hill_states',
  {
    hillId: uuid('hill_id')
      .primaryKey()
      .references(() => hills.id, { onDelete: 'cascade' }),
    ownerTeamId: uuid('owner_team_id').references(() => teams.id),
    heldSince: timestamp('held_since', { withTimezone: true }),
    capturedCount: integer('captured_count').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // FK 인덱스 (무결성 M1) — 팀별 홀딩 상태 조회·cascade용
  (t) => [index('hill_states_owner_idx').on(t.ownerTeamId)],
);

export const instances = pgTable(
  'instances',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    provider: providerKindEnum('provider').notNull(),
    providerRef: text('provider_ref'),
    kind: instanceKindEnum('kind').notNull(),
    refId: uuid('ref_id'),
    status: instanceStatusEnum('status').notNull().default('pending'),
    /**
     * 버전 고정 스냅샷 (M5 FR-C1, plan §4.1 ALTER) — 생성 시점의 resolved
     * InstanceSpec을 jsonb로 고정한다. 템플릿 업데이트가 실행 중 환경에
     * 영향주지 않으며, 서버 재시작 후에도 리셋/reset_latest가 가능하다
     * (InstanceManager의 인메모리 specCache는 내구성 없음).
     */
    specSnapshot: jsonb('spec_snapshot'),
    lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    destroyedAt: timestamp('destroyed_at', { withTimezone: true }),
  },
  (t) => [
    index('instances_event_idx').on(t.eventId),
    index('instances_team_idx').on(t.teamId),
    // 성능 H-5: 프로바이더 역참조(onScore의 providerRef 조회) 및
    // 서비스 역참조(refId+status 조회) seq scan 방지
    index('instances_provider_ref_idx').on(t.providerRef),
    index('instances_ref_idx').on(t.refId),
    // 동시성 M5: ensureInstance의 check-then-create 경합에서 동일
    // (event, team, kind, ref)의 살아있는 중복 인스턴스/컨테이너를 DB 수준
    // 차단 (destroyed 행은 이력 — 제외). refId 없는 인스턴스는 NULL 허용
    // (PG 기본 NULLS DISTINCT) — 서비스 바인딩 인스턴스의 중복이 주 목적.
    uniqueIndex('instances_live_ref_uid')
      .on(t.eventId, t.teamId, t.kind, t.refId)
      .where(sql`${t.status} <> 'destroyed'`),
  ],
);

export const scoreSnapshots = pgTable(
  'score_snapshots',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    total: integer('total').notNull().default(0),
    breakdown: jsonb('breakdown').notNull().default({}),
    rank: integer('rank'),
    takenAt: timestamp('taken_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // 복합 PK (event, team) — 테이블 수준 제약으로 렌더링한다.
  // 컬럼별 .primaryKey()는 drizzle-kit이 인라인 PK 2개(잘못된 SQL)로 렌더링할 수 있다.
  (t) => [
    primaryKey({ columns: [t.eventId, t.teamId] }),
    index('score_snapshots_event_idx').on(t.eventId),
    // FK 인덱스 (무결성 M1) — team_id는 복합 PK 후행 컬럼이라 별도 인덱스 필요
    index('score_snapshots_team_idx').on(t.teamId),
  ],
);

/**
 * 하이브리드 페이즈 정의 + 런타임 상태 (M4 §4.1).
 * 가변 상태(전이)와 스케줄러 인덱스 조회를 위해 JSONB가 아닌 테이블로 둔다.
 * mode는 'jeopardy | attack_defense | koth' (shared PhaseMode),
 * config는 PhaseConfig JSONB (shared/src/types.ts).
 */
export const phases = pgTable(
  'phases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    /** 이벤트 내 유니크 */
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    /** PhaseMode: jeopardy | attack_defense | koth */
    mode: text('mode').notNull(),
    /** 실행 순서 — 같은 order = 병렬 트랙 (FR-H1 최소 지원) */
    order: integer('order').notNull().default(1),
    /** PhaseConfig JSONB (M4 §3.2) */
    config: jsonb('config').notNull().default({}),
    status: phaseStatusEnum('status').notNull().default('upcoming'),
    scheduledStartAt: timestamp('scheduled_start_at', { withTimezone: true }),
    scheduledEndAt: timestamp('scheduled_end_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('phases_event_slug_uid').on(t.eventId, t.slug),
    index('phases_event_idx').on(t.eventId),
    // 스케줄러: upcoming + 예정 시작 시각 쿼리 (M4 §4.1)
    index('phases_schedule_idx').on(t.eventId, t.status, t.scheduledStartAt),
  ],
);

/**
 * 페이즈 결과 스냅샷 (FR-H6 불변 — M4 §3.4/§4.1).
 * 페이즈 종료 시 1회 기록, 이후 UPDATE 금지 (앱 계층 + 문서화된 제약).
 * FK 'restrict': 스냅샷 보존 — 부모(페이즈/팀) 하드 삭제 시 스냅샷이 보존된다.
 */
export const phaseSnapshots = pgTable(
  'phase_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    phaseId: uuid('phase_id')
      .notNull()
      .references(() => phases.id, { onDelete: 'restrict' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'restrict' }),
    total: integer('total').notNull().default(0),
    /** 모드별 분해 (페이즈 점수 구성) */
    breakdown: jsonb('breakdown').notNull().default({}),
    rank: integer('rank'),
    advanced: boolean('advanced').notNull().default(false),
    /** 정규화 기준 (관측 최대 팀 점수) — percent_of_max 재현용 */
    phaseMax: integer('phase_max'),
    takenAt: timestamp('taken_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('phase_snapshots_phase_team_uid').on(t.phaseId, t.teamId),
    index('phase_snapshots_phase_idx').on(t.phaseId),
    // FK 인덱스 (무결성 M1) — team_id는 유니크 인덱스 후행 컬럼이라 별도 필요
    index('phase_snapshots_team_idx').on(t.teamId),
  ],
);

/** 감사 추적 — FK 'restrict'로 부모 삭제 시 감사 로그 보존 (보안 검토 픽스). */
export const auditLog = pgTable(
  'audit_log',
  {
    id: serial('id').primaryKey(),
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'restrict' }),
    actor: jsonb('actor').notNull(),
    action: text('action').notNull(),
    before: jsonb('before'),
    after: jsonb('after'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_log_event_idx').on(t.eventId)],
);

export const announcements = pgTable(
  'announcements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    body: text('body').notNull(),
    priority: announcementPriorityEnum('priority').notNull().default('info'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdBy: uuid('created_by').notNull().references(() => users.id),
  },
  (t) => [
    index('announcements_event_idx').on(t.eventId),
    // FK 인덱스 (무결성 M1)
    index('announcements_created_by_idx').on(t.createdBy),
  ],
);

/**
 * 웹훅 구독 (FR-P2).
 * 보안 정책 (보안 검토 픽스):
 * - secret 컬럼은 앱 계층에서 AES-GCM 암호화하여 저장한다 (키: ENV WEBHOOK_SECRET_KEY).
 *   HMAC 서명에 평문이 필요하므로 해시 저장 불가 — 암호화 저장이 정답.
 * - API 응답에서 secret은 절대 평문 반환 금지 (list 시 마스킹 또는 제외 컬럼 선택).
 */
export const webhooks = pgTable(
  'webhooks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    events: text('events').array().notNull(),
    secret: text('secret').notNull(), // AES-GCM 암호화 저장 (앱 계층)
    active: boolean('active').notNull().default(true),
    lastDeliveryAt: timestamp('last_delivery_at', { withTimezone: true }),
    lastStatus: integer('last_status'),
  },
  (t) => [index('webhooks_event_idx').on(t.eventId)],
);

// ── M5 테이블 (Cyber Range · Training — plan §4.1..§4.5) ──

/**
 * 레인지 템플릿 (FR-C1, plan §4.1) — 버전 관리된 팀 환경 정의.
 * eventId가 null이면 플랫폼 라이브러리 템플릿(이벤트 간 재사용).
 * 업데이트 시 version 증가 — 실행 중 인스턴스는 생성 시점의
 * instances.spec_snapshot을 유지하고, reset_latest가 최신 버전으로 재해결한다.
 */
export const rangeTemplates = pgTable(
  'range_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** null = 플랫폼 라이브러리 (이벤트 간 재사용) */
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    /** 버전 관리 템플릿 (FR-C1) — 업데이트 시 증가 */
    version: integer('version').notNull().default(1),
    /** RangeNode[] (shared/src/types.ts) */
    topology: jsonb('topology').notNull(),
    /** RangeQuota — 노드별 + 집계 기본값 */
    quotas: jsonb('quotas').notNull(),
    /** RangeObjective[] */
    objectives: jsonb('objectives').notNull(),
    /** draft | published | archived */
    status: text('status').notNull().default('draft'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('range_templates_event_slug_uid').on(t.eventId, t.slug),
    index('range_templates_event_idx').on(t.eventId),
    // FK 인덱스 (무결성 M1)
    index('range_templates_created_by_idx').on(t.createdBy),
  ],
);

/**
 * 학습 진행률 (FR-T1/T4/T5, plan §4.2) — 행당 (user, path, challenge).
 * 경로는 events.config.training.paths JSONB에 있으므로 pathSlug는 text(FK 없음).
 * XP는 감쇠 없음(FR-T5) — xpAwarded는 단조 증가.
 */
export const trainingProgress = pgTable(
  'training_progress',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    pathSlug: text('path_slug').notNull(),
    challengeId: uuid('challenge_id')
      .notNull()
      .references(() => challenges.id, { onDelete: 'cascade' }),
    /** not_started | in_progress | solved | revealed */
    status: text('status').notNull().default('not_started'),
    attempts: integer('attempts').notNull().default(0),
    /** XP 감쇠 없음 (FR-T5) — 단조 증가 */
    xpAwarded: integer('xp_awarded').notNull().default(0),
    revealedAt: timestamp('revealed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // 복합 PK (user, path, challenge) — 테이블 수준 제약으로 렌더링한다
    // (scoreSnapshots와 동일 관례: 컬럼별 .primaryKey()는 잘못된 SQL을 낸다).
    primaryKey({ columns: [t.userId, t.pathSlug, t.challengeId] }),
    index('training_progress_user_idx').on(t.userId),
    // FK 인덱스 (무결성 M1) — challenge_id는 복합 PK 후행 컬럼이라 별도 필요
    index('training_progress_challenge_idx').on(t.challengeId),
  ],
);

/**
 * 배지 정의 (FR-T5, plan §4.3) — eventId가 null이면 플랫폼 배지.
 * 부여(user_badges)와 정의(badges)를 분리 — 정의는 재사용된다.
 */
export const badges = pgTable(
  'badges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    /** 이모지 또는 에셋 키 */
    icon: text('icon'),
    /** xp_milestone | path_completed | challenge_category | streak | manual */
    category: text('category').notNull(),
    /** 배지 기준 (예: {type:'xp_milestone', xp:1000}) */
    criteria: jsonb('criteria').notNull(),
    /** null = 플랫폼 배지 */
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'cascade' }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('badges_slug_uid').on(t.slug),
    // FK 인덱스 (무결성 M1) — 이벤트 스코프 배지 조회·cascade용
    index('badges_event_idx').on(t.eventId),
    index('badges_created_by_idx').on(t.createdBy),
  ],
);

/**
 * 사용자 배지 부여 (FR-T5, plan §4.4) — 멱등 부여.
 * 복합 PK (user, badge)가 중복 부여를 DB 수준에서 차단한다.
 */
export const userBadges = pgTable(
  'user_badges',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    badgeId: uuid('badge_id')
      .notNull()
      .references(() => badges.id, { onDelete: 'cascade' }),
    earnedAt: timestamp('earned_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.badgeId] }),
    index('user_badges_user_idx').on(t.userId),
    // FK 인덱스 (무결성 M1) — badge_id는 복합 PK 후행 컬럼 (배지 삭제 cascade용)
    index('user_badges_badge_idx').on(t.badgeId),
  ],
);

/**
 * 백업 스냅샷 (FR-O5, plan §4.5) — FR-P3 export JSON을 행으로 저장한
 * 원클릭 백업 지점. 전체 DB DR은 별도(pg_dump 크론, operations.md 문서화).
 */
export const backupSnapshots = pgTable(
  'backup_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    label: text('label'),
    schemaVersion: integer('schema_version').notNull().default(1),
    /** FR-P3 export JSON (instances 확장 포함) */
    payload: jsonb('payload').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('backup_snapshots_event_idx').on(t.eventId),
    // FK 인덱스 (무결성 M1)
    index('backup_snapshots_created_by_idx').on(t.createdBy),
  ],
);

// ── 타입 추출 (앱 계층에서 사용) ─────────────────────────

export type UserRow = typeof users.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type TeamRow = typeof teams.$inferSelect;
export type TeamMemberRow = typeof teamMembers.$inferSelect;
export type ChallengeRow = typeof challenges.$inferSelect;
export type SubmissionRow = typeof submissions.$inferSelect;
export type ScoringEventRow = typeof scoringEvents.$inferSelect;
export type ServiceRow = typeof services.$inferSelect;
export type HillRow = typeof hills.$inferSelect;
export type HillStateRow = typeof hillStates.$inferSelect;
export type InstanceRow = typeof instances.$inferSelect;
export type ScoreSnapshotRow = typeof scoreSnapshots.$inferSelect;
export type PhaseRow = typeof phases.$inferSelect;
export type PhaseSnapshotRow = typeof phaseSnapshots.$inferSelect;
export type AuditLogRow = typeof auditLog.$inferSelect;
export type AnnouncementRow = typeof announcements.$inferSelect;
export type WebhookRow = typeof webhooks.$inferSelect;
// M5 (Cyber Range · Training)
export type RangeTemplateRow = typeof rangeTemplates.$inferSelect;
export type TrainingProgressRow = typeof trainingProgress.$inferSelect;
export type BadgeRow = typeof badges.$inferSelect;
export type UserBadgeRow = typeof userBadges.$inferSelect;
export type BackupSnapshotRow = typeof backupSnapshots.$inferSelect;