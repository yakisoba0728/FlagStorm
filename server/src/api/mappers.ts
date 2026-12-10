/**
 * DB 행(Drizzle row) → 공유 DTO(@flagstorm/shared) 매퍼.
 * jsonb 컬럼은 스키마 주석의 Zod 검증 타입으로 캐스트한다.
 */
import type {
  Announcement,
  Challenge,
  ChallengeConfig,
  CompetitionMode,
  Event,
  EventConfig,
  ScoringEvent,
  ScoringRule,
  Service,
  ServiceBundle,
  Submission,
  Team,
  User,
} from '@flagstorm/shared';
import type {
  AnnouncementRow,
  ChallengeRow,
  EventRow,
  ScoringEventRow,
  ServiceRow,
  SubmissionRow,
  TeamRow,
  UserRow,
} from '../db/schema.js';

export function mapUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    locale: row.locale as User['locale'],
    role: row.role,
    createdAt: row.createdAt.toISOString(),
  };
}

export function mapEvent(row: EventRow): Event {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    status: row.status,
    modes: row.modes as CompetitionMode[],
    config: row.config as EventConfig,
    scoringRules: row.scoringRules as ScoringRule[],
    defaultLocale: row.defaultLocale as Event['defaultLocale'],
    eventDomain: row.eventDomain,
    startsAt: row.startsAt ? row.startsAt.toISOString() : null,
    endsAt: row.endsAt ? row.endsAt.toISOString() : null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapTeam(row: TeamRow, memberCount?: number): Team {
  return {
    id: row.id,
    eventId: row.eventId,
    slug: row.slug,
    name: row.name,
    joinCode: row.joinCode,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    ...(memberCount !== undefined ? { memberCount } : {}),
  };
}

export function mapChallenge(row: ChallengeRow): Challenge {
  return {
    id: row.id,
    eventId: row.eventId,
    slug: row.slug,
    title: row.title,
    description: row.description,
    category: row.category,
    points: row.points,
    status: row.status,
    sortOrder: row.sortOrder,
    config: row.config as ChallengeConfig,
    bundle: (row.bundle as ServiceBundle | null) ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapSubmission(row: SubmissionRow): Submission {
  return {
    id: row.id,
    eventId: row.eventId,
    teamId: row.teamId,
    challengeId: row.challengeId,
    kind: row.kind,
    payload: row.payload,
    idempotencyKey: row.idempotencyKey,
    result: row.result,
    pointsAwarded: row.pointsAwarded,
    meta: row.meta as Record<string, unknown>,
    createdAt: row.createdAt.toISOString(),
  };
}

export function mapScoringEvent(row: ScoringEventRow): ScoringEvent {
  return {
    id: row.id,
    eventId: row.eventId,
    teamId: row.teamId,
    type: row.type as ScoringEvent['type'],
    source: row.source,
    pointsDelta: row.pointsDelta,
    idempotencyKey: row.idempotencyKey,
    subject: row.subject as Record<string, unknown>,
    createdAt: row.createdAt.toISOString(),
  };
}

export function mapAnnouncement(row: AnnouncementRow): Announcement {
  return {
    id: row.id,
    eventId: row.eventId,
    title: row.title,
    body: row.body,
    priority: row.priority,
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    createdBy: row.createdBy,
  };
}

export function mapService(row: ServiceRow): Service {
  return {
    id: row.id,
    eventId: row.eventId,
    teamId: row.teamId,
    name: row.name,
    protocol: row.protocol,
    internalPort: row.internalPort,
    publicHost: row.publicHost,
    healthcheck: row.healthcheck as Service['healthcheck'],
    weights: row.weights as Service['weights'],
    status: row.status,
    lastCheckAt: row.lastCheckAt ? row.lastCheckAt.toISOString() : null,
    lastCheckOk: row.lastCheckOk,
    restartCount: row.restartCount,
    createdAt: row.createdAt.toISOString(),
  };
}