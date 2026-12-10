/**
 * 라우트 모듈 공통 헬퍼 — 조회/검증 boilerplate 감소.
 */
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import type { Redis } from 'ioredis';
import type {
  LeaderboardEntry,
  ScoringEvent,
} from '@flagstorm/shared';
import { events, teamMembers, teams, type EventRow, type TeamRow } from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { ScoringEventDraft } from '../ledger/types.js';

/** ZodError → 400 FastifyError (메시지에 필드 경로 포함) */
export function badRequest(app: FastifyInstance, error: z.ZodError) {
  return app.httpErrors.badRequest(
    error.issues
      .map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`)
      .join('; '),
  );
}

/** 슬러그로 이벤트를 조회하지 못하면 404 */
export async function findEventBySlug(
  db: Db,
  slug: string,
  app: FastifyInstance,
): Promise<EventRow> {
  const row = await db.query.events.findFirst({ where: eq(events.slug, slug) });
  if (!row) throw app.httpErrors.notFound(`Event not found: ${slug}`);
  return row;
}

/** 특정 이벤트에서 사용자의 팀 목록 (없으면 빈 배열) */
export async function findUserTeamsInEvent(
  db: Db,
  userId: string,
  eventId: string,
): Promise<Array<{ team: TeamRow; role: string }>> {
  return db
    .select({ team: teams, role: teamMembers.role })
    .from(teamMembers)
    .innerJoin(teams, eq(teamMembers.teamId, teams.id))
    .where(and(eq(teamMembers.userId, userId), eq(teams.eventId, eventId)));
}

/**
 * 제출/공격/캡처 등 참가자 쓰기 액션이 허용되는 이벤트 상태 게이트
 * (FR-O1 라이프사이클 — submissions.ts/services.ts/hills.ts/training.ts가 공유).
 * 종료 계열 상태(finished/archived/draft)에서는 409를 반환한다.
 */
export function isSubmittableStatus(status: string): boolean {
  return status === 'live' || status === 'published';
}

/**
 * 채점(크레딧)이 활성인 이벤트 상태 게이트 (보안 리뷰 L-4 / 코드 리뷰 M3).
 * 종료 상태(finished/archived)에서는 홀딩/토큰/업타임 크레딧이 계속
 * 누적되면 이벤트 종료 후 리더보드가 변하는 드립트가 생기므로 크레딧을
 * 중단한다. 모드 워커(hills.ts 크레딧 헬퍼, index.ts 레인지 업타임,
 * 스케줄러)가 공유한다.
 */
export function isScoringActiveStatus(status: string): boolean {
  return status === 'published' || status === 'live' || status === 'scoring';
}

/**
 * 이벤트 쓰기 권한 불리언 술어 — organizer/admin 또는 이벤트 생성자.
 * assertEventWriter(throw 버전)와 동일 술어; 라우트 분기(예: FR-J6 게이트를
 * 라이터에게만 면제)에 사용한다.
 */
export function isEventWriter(
  user: { id: string; role: string } | null | undefined,
  event: { createdBy: string },
): boolean {
  if (!user) return false;
  return (
    user.role === 'organizer' ||
    user.role === 'admin' ||
    event.createdBy === user.id
  );
}

/** 이벤트 쓰기 권한: organizer/admin 또는 이벤트 생성자 */
export function assertEventWriter(
  app: FastifyInstance,
  user: { id: string; role: string },
  event: { createdBy: string },
): void {
  if (!isEventWriter(user, event)) {
    throw app.httpErrors.forbidden(
      'Requires organizer/admin role or event creator membership',
    );
  }
}

/**
 * 공개 읽기 게이트 (M4) — draft 이벤트는 비라이터에게 404 (존재 자체를
 * 숨긴다). 이벤트 상세(GET /events/:slug)와 동일한 규칙을 서브리지소트
 * GET(문제/팀/공지/서비스/언덕/페이즈/레인지/통계/학습경로)에 적용한다.
 * 라이터 판정은 assertEventWriter와 동일 술어(organizer/admin 또는 생성자).
 */
export function assertEventReadable(
  app: FastifyInstance,
  user: { id: string; role: string } | null | undefined,
  event: { createdBy: string; status: string; slug: string },
): void {
  if (event.status !== 'draft') return;
  const isWriter =
    user?.role === 'organizer' ||
    user?.role === 'admin' ||
    event.createdBy === user?.id;
  if (!isWriter) {
    throw app.httpErrors.notFound(`Event not found: ${event.slug}`);
  }
}

/**
 * persistAndPublishScoringEvents가 소비하는 의존성의 최소 구조 형태 (H1) —
 * 전체 AppDeps와 좁은 계약(PhaseTransitionDeps 등) 모두 호환된다.
 */
export interface ScoringPipelineDeps {
  ledger: { append(drafts: ScoringEventDraft[]): Promise<ScoringEvent[]> };
  leaderboard: {
    applyScoringEvent(
      eventId: string,
      ev: {
        teamId: string | null;
        type: string;
        pointsDelta: number;
        id: number;
      },
    ): Promise<void>;
    getLeaderboard(
      eventSlug: string,
      myTeamId?: string,
    ): Promise<{ entries: LeaderboardEntry[] }>;
  };
  publisher: {
    publishLeaderboard(
      eventSlug: string,
      entries: LeaderboardEntry[],
      phaseId?: string,
    ): Promise<void>;
  };
}

/**
 * 채점 파이프라인 공통 헬퍼 (H1) — 원장 append → 리더보드 반영(이벤트당
 * applyScoringEvent 1회) → 리더보드 스냅샷 발행(배칭 1회).
 * submissions/services/hills/phases/admin의 중복된 4단계 시퀀스를 단일
 * 경로로 통합한다. 빈 초안이면 원장/발행 모두 생략한다.
 */
/**
 * 이벤트별 리더보드 발행 큐 — 같은 이벤트의 비동기 발행을 직렬화한다 (보안
 * 리뷰: out-of-order race — 나중 스냅샷이 먼저 발행되어 최신 상태가 과거로
 * 덮이는 것 방지). 이벤트 간에는 독립 발행 (교차 차단 없음). 실패 시 유한
 * 재시도(3회, 소액 백오프) 후 주기적 스냅샷 스케줄러(60s, startSnapshotScheduler)에
 * 보상 위임 — WS 클라이언트는 다음 발행에서 교정된다. console.error는 스냅샷
 * 스케줄러의 에러 핸들링 패턴과 동일 (관측성 패리티).
 */
interface LeaderboardPublishState {
  /** 새 발행 필요 (코얼레스 신호) */
  dirty: boolean;
  /** 발행 태스크 진행 중 */
  running: boolean;
}

const leaderboardPublishStates = new Map<string, LeaderboardPublishState>();

function enqueueLeaderboardPublish(
  deps: ScoringPipelineDeps,
  eventSlug: string,
): void {
  let state = leaderboardPublishStates.get(eventSlug);
  if (!state) {
    state = { dirty: false, running: false };
    leaderboardPublishStates.set(eventSlug, state);
  }
  state.dirty = true;
  // 백프레셔 (코얼레스싱): in-flight 발행이 있으면 즉시 반환 — 진행 중 태스크가
  // dirty를 보고 최신 상태로 재발행한다 (제출당 1태스크 체인의 무한 백로그 방지).
  if (state.running) return;
  state.running = true;
  void (async () => {
    try {
      // 연속 enqueue를 코얼레스 — 발행마다 "그 시점의 최신" Redis 상태를 발행
      // (applyScoringEvent가 sorted set을 동기 갱신했으므로 최신 상태 반영).
      while (state.dirty) {
        state.dirty = false;
        let ok = false;
        // 유한 재시도 (일시 실패 복구 — 보안 리뷰 #1).
        for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
          try {
            const lb = await deps.leaderboard.getLeaderboard(eventSlug);
            await deps.publisher.publishLeaderboard(eventSlug, lb.entries);
            ok = true;
          } catch (err) {
            if (attempt === 3) {
              console.error(
                '[submit] leaderboard publish failed after 3 attempts',
                err,
              );
            } else {
              await new Promise((r) => setTimeout(r, 100 * attempt));
            }
          }
        }
        if (!ok) {
          // 지속 실패: dirty 유지 (다음 enqueue가 재시도) + while 탈출
          // (무한 재시도 루프 방지). 주기 스냅샷 스케줄러가 PG에 영속 보상.
          state.dirty = true;
          break;
        }
      }
    } catch (err) {
      // 종국 폴백 (보안 리뷰: fire-and-forget Promise의 unhandled rejection이
      // 프로세스 크래시 → DoS 위험) — 내부 루프 밖으로 새는 임의 오류를 포착.
      // dirty 유지 → 다음 enqueue 재시도. 로깅 실패는 전파하지 않는다 (방어적).
      try {
        console.error('[submit] leaderboard publish task crashed', err);
      } catch {
        /* 관측성 실패가 프로세스 크래시로 격상되지 않게 */
      }
      state.dirty = true;
    } finally {
      state.running = false;
      // 한산 시 Map 정리 (이벤트별 무한 증가 방지).
      if (!state.dirty && leaderboardPublishStates.get(eventSlug) === state) {
        leaderboardPublishStates.delete(eventSlug);
      }
    }
  })();
}

export async function persistAndPublishScoringEvents(
  deps: ScoringPipelineDeps,
  eventId: string,
  eventSlug: string,
  drafts: ScoringEventDraft[],
): Promise<ScoringEvent[]> {
  if (drafts.length === 0) return [];
  const persisted = await deps.ledger.append(drafts);
  for (const se of persisted) {
    await deps.leaderboard.applyScoringEvent(eventId, {
      teamId: se.teamId,
      type: se.type,
      pointsDelta: se.pointsDelta,
      id: se.id,
    });
  }
  // 리더보드 발행은 제출 응답을 블로킹하지 않는다 (최종 일관성). applyScoringEvent가
  // Redis sorted set을 이미 동기 갱신하므로 발행은 WS 브로드캐스트뿐 — 비동기화해도
  // NFR "제출→리더보드 반영 < 2초"는 충족. 이벤트별 큐가 발행을 직렬화 (순서
  // 보장) + 유한 재시도, 최종 보상은 주기 스냅샷 스케줄러가 담당한다.
  enqueueLeaderboardPublish(deps, eventSlug);
  return persisted;
}

/** 레이트 리밋 판정 결과 (H2) */
export interface RateLimitResult {
  allowed: boolean;
  /** 현재 창 누적 카운트 */
  count: number;
  /** 초과 시 클라이언트에 전달할 Retry-After 초 */
  retryAfterSec: number;
}

/**
 * 분당 레이트 리밋 판정 (H2) — Redis INCR + EXPIRE NX(60s) 패턴을
 * 단일 헬퍼로 통합한다 (submits/attacks/restarts/captures/advances 5중 중복,
 * WS submit 경로는 realtime/ws.ts가 동일 헬퍼 사용 — 6중 중복 제거).
 * EXPIRE NX: TTL은 키에 없으면 설정 — 1회성 EXPIRE 실패가 다음 제출에서
 * 자연 복구된다 (TTL 없는 키로 인한 영구 rate limit 방지; ws.ts와 동일 교훈).
 * 429 응답·Retry-After 헤더·감사 기록은 호출자 책임 (액션 명명이 라우트마다
 * 다르므로 헬퍼는 판정만 수행한다).
 */
export async function rateLimitHit(
  redis: Redis,
  key: string,
  limit: number,
): Promise<RateLimitResult> {
  const count = await redis.incr(key);
  await redis.expire(key, 60, 'NX');
  if (count > limit) {
    const ttl = await redis.ttl(key);
    return { allowed: false, count, retryAfterSec: ttl > 0 ? ttl : 60 };
  }
  return { allowed: true, count, retryAfterSec: 60 };
}