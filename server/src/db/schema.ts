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
  (t) => [uniqueIndex('events_slug_uid').on(t.slug)],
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

export const hillStates = pgTable('hill_states', {
  hillId: uuid('hill_id')
    .primaryKey()
    .references(() => hills.id, { onDelete: 'cascade' }),
  ownerTeamId: uuid('owner_team_id').references(() => teams.id),
  heldSince: timestamp('held_since', { withTimezone: true }),
  capturedCount: integer('captured_count').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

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
    lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    destroyedAt: timestamp('destroyed_at', { withTimezone: true }),
  },
  (t) => [
    index('instances_event_idx').on(t.eventId),
    index('instances_team_idx').on(t.teamId),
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
  (t) => [index('announcements_event_idx').on(t.eventId)],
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
export type AuditLogRow = typeof auditLog.$inferSelect;
export type AnnouncementRow = typeof announcements.$inferSelect;
export type WebhookRow = typeof webhooks.$inferSelect;