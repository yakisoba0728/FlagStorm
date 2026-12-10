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

/**
 * 공개(관전) 뷰 이벤트 — 내부 필드 제외된 축소 형태.
 * mapEvent와 달리 scoringRules/createdBy/eventDomain/config를 노출하지 않는다.
 */
export interface PublicEvent {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  status: Event['status'];
  modes: Event['modes'];
  startsAt: string | null;
  endsAt: string | null;
  defaultLocale: Event['defaultLocale'];
}

/**
 * 공개(관전) 관점 이벤트 맵핑 — 내부 필드를 가린다 (NFR-6).
 * - 작성자/운영자(라이터): 전체 형태 (mapEvent와 동일)
 * - 그 외(비로그인/참가자): id/slug/name/description/status/modes/startsAt/
 *   endsAt/defaultLocale만 반환 (scoringRules, createdBy, 내부 eventDomain 제외)
 */
export function mapEventForPublic(
  row: EventRow,
  isWriter: boolean,
): Event | PublicEvent {
  const base = mapEvent(row);
  if (isWriter) return base;
  return {
    id: base.id,
    slug: base.slug,
    name: base.name,
    description: base.description,
    status: base.status,
    modes: base.modes,
    startsAt: base.startsAt,
    endsAt: base.endsAt,
    defaultLocale: base.defaultLocale,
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

/**
 * 참가자 관점 문제 맵핑 — 정답 노출 필드를 가린다.
 * - 운영자/작성자에게는 전체 config (mapChallenge와 동일)
 * - 참가자에게는 flag에서 {type}만, hints에서 {id, cost}만 반환
 *   (value/pattern/dynamicSecretRef 등 정답 hintText/revealAt 숨김)
 */
export function mapChallengeForPlayer(
  row: ChallengeRow,
  isWriter: boolean,
): Challenge {
  const base = mapChallenge(row);
  if (isWriter) return base;
  const config = base.config;
  return {
    ...base,
    config: {
      ...config,
      flag: { type: config.flag.type },
      // Hint 계약상 text가 필수이지만 참가자 뷰에서는 숨긴다 — 구조적 부분 집합
      hints: config.hints.map(
        (h) => ({ id: h.id, cost: h.cost }) as Challenge['config']['hints'][number],
      ),
    },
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