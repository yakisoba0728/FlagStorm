/**
 * King of the Hill (KoTH) API — 언덕 CRUD + 캡처 (FR-K1~K10).
 *
 * 라우트 (prefix `/api`, 이벤트 스코프):
 * - POST   /events/:slug/hills            언덕 생성 (hills + hill_states 행)
 * - GET    /events/:slug/hills            이벤트 언덕 목록 + 현재 상태/소유 팀
 * - GET    /events/:slug/hills/:hillId    언덕 상세 + 라이브 상태
 * - PATCH  /events/:slug/hills/:hillId    holdRatePerSec/config 갱신 (config deep-merge)
 * - POST   /events/:slug/hills/:hillId/capture  캡처 판정 → 소유권 이전 → 채점
 * - DELETE /events/:slug/hills/:hillId    언덕 은퇴 (status='retired' 소프트 삭제)
 *
 * 캡처 시맨틱 (evaluateCapture, engines/koth.ts):
 * - `flag_submit`: 호출자의 팀이 캡처. 플래그는 조건이 참조하는 문제의
 *   config.flag로 검증된다 (deps.jeopardyEngine.validateFlag — Jeopardy와
 *   동일한 정규화/검증 경로).
 * - `service_healthy`: 참조 서비스의 소유 팀이 캡처 (서비스 행의 teamId).
 *   호출자는 이벤트 멤버면 누구나 트리거 가능 — 소유권은 서비스가 결정한다.
 * - 소유권은 언덕당 1개 (hill_states.ownerTeamId 단일 컬럼 — 스키마 제약).
 *   maxOwners > 1은 생성 시 허용하지만 현 스키마에서는 선점(first-come)
 *   단일 소유로 동작한다 (문서화된 한계).
 *   Q3 결정 (2026-12-10, 창립자 ruling): first-come 단일 소유가 M3의
 *   의도된 동작 — maxOwners > 1 멀티소유자는 M4+ 백로그로 기록된다.
 * - 같은 팀의 재캡처는 409 (no-op — 점수 그라인딩 방지).
 *
 * 채점 파이프라인 (submissions.ts와 동일 패턴):
 * 엔진 초안 → ledger.append(멱등) → leaderboard.applyScoringEvent →
 * publishLeaderboard(배칭 1회) + 피드 발행. 캡처 1건당 원장 append는 1회로
 * 배칭한다 (홀딩 정산 + 토큰 보너스 초안을 합쳐서).
 *
 * ─────────────────────────────────────────────────────────────
 * 워커 와이어링 가이드 (index.ts) — 홀딩 점수/토큰/자동 해제/로테이션
 * ─────────────────────────────────────────────────────────────
 *
 * 1) 홀딩 점수 누적 (FR-K2) — 라이브 이벤트당 60초 틱 (에폭 정렬):
 *    - `accrueKothHoldPoints(deps, eventId, now?)` (아래 export)가 루프를
 *      구현한다: 이벤트 상태 게이트(published/live/scoring — 종료 상태의
 *      드립트 방지) → active 언덕 × 소유자 있는 hill_states → FR-K4 로테이션
 *      (rotation.enabled이면 computeRotationEvents로 현재 창 활성 언덕만)
 *      → FR-K9 킹 파일(evaluateKingFileState — 소유 팀 이름이 valid일 때만
 *      크레딧) → computeHoldPointsEvents(heldSince→now, lastCreditedAt: null)
 *      → ledger.append → leaderboard 반영 → publishLeaderboard(틱당 1회).
 *    - 멱등성: 키 `koth_hold:{hill}:{team}:{창}:{heldSinceTick}`가 결정적
 *      이라 틱 재실행/재시도는 원장 UNIQUE 키로 dedup된다 (ADR-004).
 *    - 주의: hill_states에 lastCreditedAt 컬럼이 없다 (스키마 변경 금지).
 *      lastCreditedAt: null로 매 틱 heldSince부터 전 창을 재계산하며,
 *      서브초 잔여분은 워커 틱을 60초 에폭 경계에 정렬하면 마지막 창이
 *      흡수한다 (노 드리프트 — 엔진 주석 참조). index.ts는 에폭 정렬 틱을
 *      사용한다: 초기 지연 = 60_000 - (Date.now() % 60_000) 후 60초 간격.
 *    - 와이어링 (index.ts): setTimeout으로 에폭 경계 정렬 후 setInterval(60_000),
 *      unref() (종료 드레이닝 차단 방지), 종료 시 clearInterval.
 *
 * 2) 캡처 토큰 만료 (FR-K3/K7) — 같은 틱(또는 별도 워커):
 *    - `accrueKothCaptureTokens(deps, eventId, now?)` (아래 export):
 *      retired가 아닌 언덕의 hill.config.tokens(예약 키 — 캡처 시 발급,
 *      validateTokenOwnership로 발급 팀에 바인딩됨)를 순회하되
 *      **현재 언덕 소유자와 토큰 팀이 일치하는 토큰만** 평가한다 (FR-K3
 *      "TTL 내 유지 시 보너스" — 미보유 토큰은 보너스 없음).
 *      computeCaptureTokenEvents → KOTH_CAPTURE_BONUS (키 `koth_tok:{tokenId}`,
 *      토큰당 1회 멱등). 만료 전 토큰은 [], 만료 후 재평가는 dedup된다.
 *    - 토큰은 hill.config.tokens에 저장된다 (별도 테이블 없음 — 스키마
 *      변경 금지). 발급 시 최근 50개로 캡된다 (무한 성장 방지).
 *
 * 3) 자동 해제 (FR-K8) — `autoReleaseKothHills(deps, eventId, now?)` (아래
 *    export, index.ts 틱에서 호출): evaluateAutoRelease로 유예 초과 홀더를
 *    자동 해제한다.
 *    - 유예: 이벤트 설정 koth.autoReleaseGraceMin(분) ?? 기본 10분
 *      (DEFAULT_AUTO_RELEASE_GRACE_MIN — 언덕 설정 계약에 필드 없음).
 *    - 해제 절차: 먼저 computeHoldPointsEvents로 홀딩 정산(KOTH_HOLD) →
 *      hill_states {ownerTeamId: null, heldSince: null} 갱신
 *      (capturedCount 보존) → 감사 로그('hill.auto_released') + 피드 발행.
 *
 * 4) 언덕 로테이션 (FR-K4) — computeRotationEvents({hills, rotation,
 *    eventStart, now}): 이벤트 시작(startsAt ?? createdAt) 기준 intervalMin분
 *    윈도우마다 언덕 1개가 활성.
 *    - accrueKothHoldPoints가 rotation.enabled 이벤트에서 현재 창의 활성
 *      언덕 외 홀딩 크레딧을 내장 skip한다 (호출자 필터 불요).
 *    - 경계 통과(rotated=true) 시 announcement 발행은 선택 사항
 *      (publisher.publishAnnouncement, createdBy: 'system').
 *
 * 5) 언덕 상태 (FR-K1) — PATCH status: 'active' | 'paused'. 'paused'언덕은
 *    홀딩 크레딧(accrueKothHoldPoints는 status='active'만 대상)과 캡처
 *    (캡처 게이트 hill.status==='active')에서 제외된다. 'retired'는 DELETE 전용.
 * ─────────────────────────────────────────────────────────────
 */
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type {
  ChallengeConfig,
  EventConfig,
  Hill,
  HillState,
  ScoringEvent,
  ScoringRule,
} from '@flagstorm/shared';
import { deepMergeConfig } from '@flagstorm/shared';
import {
  auditLog,
  challenges,
  events,
  hills,
  hillStates,
  services,
  teams,
  type HillRow,
  type HillStateRow,
} from '../db/schema.js';
import type { AppDeps, AppOptions } from '../app.js';
import type { ScoringEventDraft } from '../ledger/types.js';
import {
  computeCaptureTokenEvents,
  computeHoldPointsEvents,
  computeRotationEvents,
  evaluateAutoRelease,
  evaluateCapture,
  evaluateKingFileState,
} from '../engines/koth.js';
import {
  assertEventReadable,
  assertEventWriter,
  badRequest,
  findEventBySlug,
  findUserTeamsInEvent,
  isScoringActiveStatus,
  isSubmittableStatus,
  persistAndPublishScoringEvents,
  rateLimitHit,
} from './helpers.js';
import { requireAuth } from './auth.js';

// ─────────────────────────────────────────────
// DTO
// ─────────────────────────────────────────────

/** 언덕 + 현재 상태 + 소유 팀 (목록/상세 응답) */
export interface HillWithState extends Hill {
  state: HillState;
  ownerTeam: { id: string; slug: string; name: string } | null;
}

/** 캡처 토큰 DTO (응답 + hill.config.tokens 저장 형태) */
export interface CaptureTokenDto {
  id: string;
  /** 바인딩된 팀 (validateTokenOwnership — FR-K7) */
  teamId: string;
  issuedAt: string;
  expiresAt: string;
  bonus: number;
}

/** POST /hills/:id/capture 응답 */
export interface CaptureHillResponse {
  captured: boolean;
  /** evaluateCapture 판정 근거 (분쟁 감사용) */
  reason: string;
  hill: Hill;
  state: HillState;
  /** 캡처로 발행된 채점 이벤트 (홀딩 정산 + 토큰 보너스) */
  scoringEvents: ScoringEvent[];
  /** tokenEnabled일 때 발급된 캡처 토큰 */
  token?: CaptureTokenDto;
}

/** 언덕 레벨 KoTH 설정 (해결된 형태) */
export interface HillKothConfig {
  tokenEnabled: boolean;
  ttlSec: number;
  bonus: number;
  rotation: { enabled: boolean; intervalMin: number };
  /** 예약 키 — 캡처 시 발급되는 토큰 (호출자가 PATCH로 덮어쓰지 않 권장) */
  tokens?: CaptureTokenDto[];
}

// ─────────────────────────────────────────────
// Zod 스키마
// ─────────────────────────────────────────────

/** 캡처 조건 — service_healthy(서비스 헬스) | flag_submit(플래그 제출) */
const captureConditionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('service_healthy'),
    serviceId: z.string().uuid('serviceId must be a uuid'),
  }),
  z.object({
    type: z.literal('flag_submit'),
    challengeId: z.string().uuid('challengeId must be a uuid'),
  }),
]);

/** 언덕 KoTH 설정 (부분 — 생성/PATCH 공통, 기본값은 이벤트 config에서 채움) */
const hillConfigSchema = z.object({
  tokenEnabled: z.boolean().optional(),
  // 범위 경계는 shared eventConfigInputSchema.koth.captureToken과 정렬
  // (scoring-b M3 — 음수 bonus 같은 비정상 값은 설정 시점 400)
  ttlSec: z.number().int().min(10).max(86400).optional(),
  bonus: z.number().int().min(0).max(100000).optional(),
  rotation: z
    .object({
      enabled: z.boolean().optional(),
      intervalMin: z.number().int().min(1).max(10080).optional(),
    })
    .optional(),
});

const createHillSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(5000).optional(),
  captureCondition: captureConditionSchema,
  // 범위 경계는 shared eventConfigInputSchema.koth.holdRatePerSec와 정렬
  holdRatePerSec: z.number().int().min(1).max(10000).optional(),
  maxOwners: z.number().int().positive().optional(),
  config: hillConfigSchema.optional(),
});

const patchHillSchema = z.object({
  holdRatePerSec: z.number().int().min(1).max(10000).optional(),
  config: hillConfigSchema.optional(),
  /**
   * 언덕 상태 (코드 리뷰 M4 — 'paused' 배선): 'paused'언덕은 홀딩 크레딧
   * (accrueKothHoldPoints는 status='active'만 대상)과 캡처(active 게이트)에서
   * 제외된다. 'retired'는 DELETE 전용.
   */
  status: z.enum(['active', 'paused']).optional(),
});

/** 캡처 요청 본문 — flag_submit 조건에서만 flag 사용 */
const captureSchema = z.object({
  flag: z.string().min(1).max(5000).optional(),
});

// ─────────────────────────────────────────────
// 매퍼 + 기본값
// ─────────────────────────────────────────────

/** hills 행 → 공유 Hill 엔티티 */
export function mapHill(row: HillRow): Hill {
  return {
    id: row.id,
    eventId: row.eventId,
    name: row.name,
    description: row.description,
    captureCondition: row.captureCondition as Hill['captureCondition'],
    holdRatePerSec: row.holdRatePerSec,
    maxOwners: row.maxOwners,
    config: row.config as Record<string, unknown>,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}

/** hill_states 행 → 공유 HillState 엔티티 */
export function mapHillState(row: HillStateRow): HillState {
  return {
    hillId: row.hillId,
    ownerTeamId: row.ownerTeamId,
    heldSince: row.heldSince ? row.heldSince.toISOString() : null,
    capturedCount: row.capturedCount,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** state 행이 없는 언덕(방어)에 대한 기본 상태 */
function defaultHillState(hill: HillRow): HillState {
  return {
    hillId: hill.id,
    ownerTeamId: null,
    heldSince: null,
    capturedCount: 0,
    updatedAt: hill.createdAt.toISOString(),
  };
}

/**
 * 언덕 KoTH 설정 해결 — 저장된 config > 이벤트 config.koth > 코드 기본값.
 * 이벤트 기본값은 DEFAULT_EVENT_CONFIG.koth와 정합
 * (captureToken: {enabled: false, ttlSec: 300, bonus: 50}).
 */
export function resolveHillConfig(
  eventConfig: EventConfig | undefined,
  stored: Record<string, unknown> | undefined,
): HillKothConfig {
  const koth = eventConfig?.koth;
  const ct = koth?.captureToken;
  const s = (stored ?? {}) as {
    tokenEnabled?: boolean;
    ttlSec?: number;
    bonus?: number;
    rotation?: { enabled?: boolean; intervalMin?: number };
    tokens?: CaptureTokenDto[];
  };
  return {
    tokenEnabled: s.tokenEnabled ?? ct?.enabled ?? false,
    ttlSec: s.ttlSec ?? ct?.ttlSec ?? 300,
    bonus: s.bonus ?? ct?.bonus ?? 50,
    rotation: {
      enabled: false,
      intervalMin: 30,
      ...koth?.rotation,
      ...s.rotation,
    },
    ...(Array.isArray(s.tokens) ? { tokens: s.tokens } : {}),
  };
}

/** 언덕 생성 시 저장할 설정 — 이벤트 기본값으로 채운 완전한 형태 */
function withHillConfigDefaults(
  eventConfig: EventConfig | undefined,
  partial: z.infer<typeof hillConfigSchema> | undefined,
): Record<string, unknown> {
  const resolved = resolveHillConfig(eventConfig, partial);
  const { tokens: _tokens, ...config } = resolved;
  return config;
}

/**
 * 홀더 AFK 자동 해제 유예 기간(분) — FR-K8. 언덕 설정 계약에 필드가 없어
 * 워커 상수로 둔다 (hills.ts 헤더 와이어링 가이드 참조). 이벤트 설정으로
 * 오버라이드 가능: config.koth.autoReleaseGraceMin (캐스트 읽기).
 * (채점 크레딧 활성 상태 게이트 isScoringActiveStatus는 helpers.ts로
 * 이동 — M2 상태 게이트 통합, index.ts 모드 워커가 동일 헬퍼 사용.)
 */
export const DEFAULT_AUTO_RELEASE_GRACE_MIN = 10;

/** 팀당 캡처 레이트 리밋 기본값 (M-2 — submissions.ts Redis 패턴 준용) */
const DEFAULT_CAPTURES_PER_MIN_PER_TEAM = 30;

// ─────────────────────────────────────────────
// 워커 헬퍼 (index.ts 와이어링 — 파일 상단 가이드 참조)
// ─────────────────────────────────────────────

/**
 * KoTH 채점 파이프라인은 공통 헬퍼 persistAndPublishScoringEvents(helpers.ts)
 * 를 직접 사용한다 (H1) — 원장 append → 리더보드 반영 → 발행 배칭.
 * 빈 초안 목록이면 아무것도 하지 않는다 (원장 변경 없음 → 발행 불필요).
 * (이전: 로컬 persistAndPublishKothEvents 래퍼 + 이벤트 슬러그 재조회 — 제거)
 *
 * 호출 형태: persistAndPublishScoringEvents(deps, eventId, eventSlug, drafts)
 */

/**
 * 규칙 알림 중계 (submissions.ts 패턴) — 'feed'는 피드 항목, 'announcement'는
 * WS 브로드캐스트 전용(영속화 없음, createdBy: 'system'). hill_captured/
 * hill_released 트리거의 notifications를 캡처/자동 해제 경로가 공유한다.
 */
async function relayRuleNotifications(
  deps: AppDeps,
  eventSlug: string,
  eventId: string,
  notifications: Array<{ channel: 'feed' | 'announcement'; message: string }>,
  at: Date,
): Promise<void> {
  for (const notification of notifications) {
    if (notification.channel === 'feed') {
      await deps.publisher.publishFeedItem(eventSlug, {
        at: at.toISOString(),
        kind: 'system',
        text: notification.message,
      });
    } else {
      await deps.publisher.publishAnnouncement(eventSlug, {
        id: randomUUID(),
        eventId,
        title: 'Rule notification',
        body: notification.message,
        priority: 'info',
        publishedAt: at.toISOString(),
        createdBy: 'system',
      });
    }
  }
}

/**
 * 크레딧 헬퍼가 필요로 하는 이벤트 행 최소 형태 — db.query.events.findFirst의
 * 반환 행이 구조적으로 만족한다 (타입 import 결합 회피).
 */
interface AccrualEvent {
  id: string;
  status: string;
  config: unknown;
  startsAt: Date | null;
  createdAt: Date;
}

/**
 * 홀딩 점수 초안 계산 (FR-K2) — 이벤트의 active 언덕 × 소유자 홀딩에 대해
 * heldSince→now 구간의 KOTH_HOLD 이벤트를 계산한다 (영속/발행 없음 —
 * standalone 틱과 merged 틱(L9)이 공유).
 *
 * 게이트 (보안 리뷰 L-4 / 코드 리뷰 M3, M4):
 * - 이벤트 상태: finished/archived면 크레딧 없음 (isScoringActiveStatus).
 * - FR-K4 로테이션: rotation.enabled 이벤트에서는 현재 로테이션 창의
 *   활성 언덕만 크레딧 (computeRotationEvents — 이벤트 시작 기준 윈도우).
 * - FR-K9 킹 파일: 킹 파일 내용 = 소유 팀 이름. evaluateKingFileState가
 *   'valid'가 아닌 인터벌(소유자 없음/팀명 미기재)에는 홀딩 점수 없음.
 *
 * 멱등: 결정적 멱등성 키(엔진 참조) 때문에 같은 틱 재실행은 원장에서
 * dedup된다. lastCreditedAt은 hill_states에 컬럼이 없으므로 null
 * (매번 heldSince부터 재계산 — 키 기반 dedup으로 안전). 서브초 잔여분은
 * 워커 틱을 60초 에폭 경계에 정렬하면 마지막 창이 흡수한다 (노 드리프트).
 */
async function computeHoldDrafts(
  deps: AppDeps,
  eventId: string,
  event: AccrualEvent,
  now: Date,
): Promise<ScoringEventDraft[]> {
  // 이벤트 종료 후 드립트 방지 — 종료 상태에서 크레딧 중단
  if (!isScoringActiveStatus(event.status)) return [];
  const eventConfig = event.config as EventConfig;

  // active 언덕 + 상태 행 + 소유 팀 (킹 파일 판정용 팀 이름 포함).
  // 결정적 순서(생성 시각 → id) — FR-K4 로테이션의 hills[i mod n] 인덱스가
  // 쿼리 순서에 의존하므로 정렬한다.
  const rows = await deps.db
    .select({ hill: hills, state: hillStates, owner: teams })
    .from(hills)
    .leftJoin(hillStates, eq(hillStates.hillId, hills.id))
    .leftJoin(teams, eq(teams.id, hillStates.ownerTeamId))
    .where(and(eq(hills.eventId, eventId), eq(hills.status, 'active')))
    .orderBy(asc(hills.createdAt), asc(hills.id));

  // FR-K4 로테이션 — 현재 창의 활성 언덕만 홀딩 크레딧 대상
  let eligible = rows;
  const rotation = eventConfig.koth?.rotation;
  if (rotation?.enabled) {
    const rotationEval = computeRotationEvents({
      hills: rows.map((r) => ({ id: r.hill.id, name: r.hill.name })),
      rotation,
      eventStart: event.startsAt ?? event.createdAt,
      now,
    });
    const activeIds = new Set(rotationEval.activeHillIds);
    eligible = rows.filter((r) => activeIds.has(r.hill.id));
  }

  const drafts: ScoringEventDraft[] = [];
  for (const r of eligible) {
    if (!r.state?.ownerTeamId || !r.state.heldSince) continue;
    // FR-K9 킹 파일 — 소유 팀 이름이 유효한 킹 파일일 때만 홀딩 점수
    const kingFile = evaluateKingFileState(r.owner ? r.owner.name : null);
    if (kingFile.state !== 'valid') continue;
    drafts.push(
      ...computeHoldPointsEvents({
        eventId,
        hillId: r.hill.id,
        teamId: r.state.ownerTeamId,
        holdRatePerSec: r.hill.holdRatePerSec,
        heldSince: r.state.heldSince,
        now,
        lastCreditedAt: null,
      }),
    );
  }
  return drafts;
}

/**
 * 홀딩 점수 누적 틱 (FR-K2) — standalone 호출 형태: 계산 → 영속 → 발행.
 * 병합 형태(단일 발행, L9)는 accrueKothTick 참조.
 *
 * 반환: 영속된 채점 이벤트 (재실행 시에도 draft당 행 하나).
 */
export async function accrueKothHoldPoints(
  deps: AppDeps,
  eventId: string,
  now: Date = new Date(),
): Promise<ScoringEvent[]> {
  const event = await deps.db.query.events.findFirst({
    where: eq(events.id, eventId),
  });
  if (!event) return [];
  const drafts = await computeHoldDrafts(deps, eventId, event, now);
  return persistAndPublishScoringEvents(deps, eventId, event.slug, drafts);
}

/**
 * 캡처 토큰 보너스 초안 계산 (FR-K3/K7) — retired가 아닌 언덕의
 * hill.config.tokens(예약 키)를 순회하며 만료된 토큰의 KOTH_CAPTURE_BONUS를
 * 계산한다 (영속/발행 없음 — standalone 틱과 merged 틱(L9)이 공유).
 *
 * 소유권 조건 (FR-K3, 보안 리뷰 M-1): "TTL 내 유지 시 보너스" — 토큰 팀이
 * **현재 언덕 소유자**일 때만 평가한다. 캡처 후 언덕을 양보한 팀의 토큰은
 * 만료돼도 보너스 없음 (교대 캡처 담합으로 보너스 무한 반복 방지).
 *
 * 게이트: 이벤트 종료(finished/archived) 후 크레딧 중단 (L-4 드립트 방지).
 * 멱등: 키 `koth_tok:{tokenId}` — 토큰당 1회. 만료 전 토큰은 [],
 * 만료 후 재평가는 원장 dedup으로 안전하다.
 */
async function computeTokenDrafts(
  deps: AppDeps,
  eventId: string,
  event: AccrualEvent,
  now: Date,
): Promise<ScoringEventDraft[]> {
  if (!isScoringActiveStatus(event.status)) return [];
  const eventConfig = event.config as EventConfig;
  const hillRows = await deps.db
    .select()
    .from(hills)
    .where(and(eq(hills.eventId, eventId), sql`${hills.status} <> 'retired'`));

  // 소유권 조회 (FR-K3) — 언덕별 현재 소유 팀을 1query로 일괄 조회
  const stateRows =
    hillRows.length === 0
      ? []
      : await deps.db
          .select()
          .from(hillStates)
          .where(
            inArray(
              hillStates.hillId,
              hillRows.map((h) => h.id),
            ),
          );
  const ownerByHill = new Map<string, string | null>(
    stateRows.map((s) => [s.hillId, s.ownerTeamId]),
  );

  const drafts: ScoringEventDraft[] = [];
  for (const hill of hillRows) {
    const cfg = resolveHillConfig(eventConfig, hill.config as Record<string, unknown>);
    if (!cfg.tokenEnabled || !cfg.tokens || cfg.tokens.length === 0) continue;
    const ownerId = ownerByHill.get(hill.id) ?? null;
    for (const t of cfg.tokens) {
      // 미보유 토큰 → 보너스 없음 (TTL 내 소유 유지 조건 — FR-K3/M-1)
      if (ownerId !== t.teamId) continue;
      drafts.push(
        ...computeCaptureTokenEvents({
          eventId,
          hillId: hill.id,
          teamId: t.teamId,
          token: {
            id: t.id,
            issuedAt: new Date(t.issuedAt),
            expiresAt: new Date(t.expiresAt),
            bonus: t.bonus,
          },
          now,
          config: { enabled: cfg.tokenEnabled, ttlSec: cfg.ttlSec, bonus: cfg.bonus },
        }),
      );
    }
  }
  return drafts;
}

/**
 * 캡처 토큰 만료 평가 틱 (FR-K3/K7) — standalone 호출 형태.
 * 병합 형태(단일 발행, L9)는 accrueKothTick 참조.
 */
export async function accrueKothCaptureTokens(
  deps: AppDeps,
  eventId: string,
  now: Date = new Date(),
): Promise<ScoringEvent[]> {
  const event = await deps.db.query.events.findFirst({
    where: eq(events.id, eventId),
  });
  if (!event) return [];
  const drafts = await computeTokenDrafts(deps, eventId, event, now);
  return persistAndPublishScoringEvents(deps, eventId, event.slug, drafts);
}

/**
 * KoTH 통합 틱 (L9 수정) — 홀딩 점수 + 캡처 토큰 보너스를 한 번의 평가 패스,
 * 원장 append 1회, 발행 1회로 배칭한다. 기존 두 함수 순차 호출(분당 리더보드
 * 2회 발행)을 대체한다.
 *
 * 자동 해제(autoReleaseKothHills)는 같은 틱에서 별도로 호출된다 — 고유한
 * 부수효과(상태 갱신/감사/피드)가 있고 발행 빈도가 낮기 때문 (언덕당 유예
 * 기간당 1회).
 */
export async function accrueKothTick(
  deps: AppDeps,
  eventId: string,
  now: Date = new Date(),
): Promise<ScoringEvent[]> {
  const event = await deps.db.query.events.findFirst({
    where: eq(events.id, eventId),
  });
  if (!event) return [];
  const [holdDrafts, tokenDrafts] = await Promise.all([
    computeHoldDrafts(deps, eventId, event, now),
    computeTokenDrafts(deps, eventId, event, now),
  ]);
  return persistAndPublishScoringEvents(deps, eventId, event.slug, [
    ...holdDrafts,
    ...tokenDrafts,
  ]);
}

/** autoReleaseKothHills 반환 — 자동 해제된 언덕 목록 */
export interface AutoReleaseResult {
  hillId: string;
  hillName: string;
  /** 해제된 홀더 팀 (유예 초과 시점) */
  ownerTeamId: string;
  /**
   * 해제 배치로 발행된 채점 이벤트 — 홀딩 정산(KOTH_HOLD) + hill_released
   * 규칙 초안 (규칙 있는 이벤트에서만). 단일 append 배칭 (L9 패턴).
   */
  settledEvents: ScoringEvent[];
}

/**
 * 홀더 AFK 자동 해제 (FR-K8) — 소유자가 있는 active 언덕에 대해 evaluateAutoRelease로
 * 유예 초과 홀딩을 판정하고 자동 해제한다 (hills.ts 헤더 와이어링 가이드 절차).
 *
 * 절차: 홀딩 정산(KOTH_HOLD — 엔진 멱등 키로 이미 크레딧된 틱과 dedup) →
 * hill_states {ownerTeamId: null, heldSince: null} (capturedCount 보존) →
 * 감사 로그('hill.auto_released') + 피드 발행.
 *
 * 게이트: 이벤트 종료(finished/archived) 후 자동 해제 중단 (L-4).
 * 유예: 이벤트 설정 koth.autoReleaseGraceMin(분, 캐스트 읽기) ?? 기본 10분.
 */
export async function autoReleaseKothHills(
  deps: AppDeps,
  eventId: string,
  now: Date = new Date(),
): Promise<AutoReleaseResult[]> {
  const event = await deps.db.query.events.findFirst({
    where: eq(events.id, eventId),
  });
  if (!event) return [];
  if (!isScoringActiveStatus(event.status)) return [];
  const eventConfig = event.config as EventConfig;
  const graceMin =
    (eventConfig.koth as { autoReleaseGraceMin?: number } | undefined)
      ?.autoReleaseGraceMin ?? DEFAULT_AUTO_RELEASE_GRACE_MIN;

  const rows = await deps.db
    .select({ hill: hills, state: hillStates })
    .from(hills)
    .innerJoin(hillStates, eq(hillStates.hillId, hills.id))
    .where(
      and(
        eq(hills.eventId, eventId),
        eq(hills.status, 'active'),
        sql`${hillStates.ownerTeamId} IS NOT NULL`,
        sql`${hillStates.heldSince} IS NOT NULL`,
      ),
    );

  const results: AutoReleaseResult[] = [];
  for (const r of rows) {
    // SQL 필터(ownerTeamId/heldSince IS NOT NULL)로 NonNull 보장 — TS 방어
    if (!r.state.ownerTeamId || !r.state.heldSince) continue;
    const evaluation = evaluateAutoRelease({
      ownerTeamId: r.state.ownerTeamId,
      heldSince: r.state.heldSince,
      now,
      graceMin,
    });
    if (!evaluation.release) continue;

    // 1) 팀 조회 — 규칙 트리거(teamSlug) + 피드 발행에 필요 (1단계로 이동)
    const team = await deps.db.query.teams.findFirst({
      where: eq(teams.id, r.state.ownerTeamId),
    });

    // 2) hill_released 규칙 트리거 (M4 T7) — 규칙 초안을 정산 배치에 병합
    //    (단일 append 유지). 결정적 uniqueRef — 재시도 시 원장 dedup.
    //    규칙 없는 이벤트는 평가 생략 (성능).
    const releaseRules =
      ((event.scoringRules ?? []) as ScoringRule[]).length === 0
        ? null
        : await deps.rulesEvaluator(event.scoringRules as ScoringRule[], {
            trigger: 'hill_released',
            subject: {
              eventId: event.id,
              teamId: r.state.ownerTeamId,
              teamSlug: team?.slug ?? null,
              hillId: r.hill.id,
              hillName: r.hill.name,
              uniqueRef: `hill_release:${r.hill.id}:${r.state.ownerTeamId}:${now.toISOString()}`,
            },
            context: {
              eventId: event.id,
              startsAt: event.startsAt
                ? event.startsAt.toISOString()
                : null,
              now: now.toISOString(),
            },
          });

    // 3) 홀딩 정산 + 규칙 초안 — 단일 append/publish
    //    (이미 크레딧된 틱과는 엔진 멱등 키로 dedup된다)
    const settled = await persistAndPublishScoringEvents(
      deps,
      eventId,
      event.slug,
      [
        ...computeHoldPointsEvents({
          eventId,
          hillId: r.hill.id,
          teamId: r.state.ownerTeamId,
          holdRatePerSec: r.hill.holdRatePerSec,
          heldSince: r.state.heldSince,
          now,
          lastCreditedAt: null,
        }),
        ...(releaseRules?.events ?? []),
      ],
    );

    // 4) 소유권 해제 — capturedCount는 보존 (캡처 이력).
    //    H1(review-infra): SELECT(3단계 조회)와 UPDATE 사이에 동시 캡처가
    //    소유권을 덮어쓴 경우의 lost update를 방지한다 — 읽은 소유권
    //    조건부 UPDATE, 0행이면 이미 전이된 것이므로 자동 해제를 skip한다.
    const released = await deps.db
      .update(hillStates)
      .set({ ownerTeamId: null, heldSince: null, updatedAt: now })
      .where(
        and(
          eq(hillStates.hillId, r.hill.id),
          eq(hillStates.ownerTeamId, r.state.ownerTeamId),
          eq(hillStates.heldSince, r.state.heldSince),
        ),
      )
      .returning();
    if (released.length === 0) {
      // 동시 캡처가 소유권을 이미 변경 — 감사/피드/결과 생략 (다음 틱에서 재평가)
      continue;
    }

    // 5) 감사 로그 + 규칙 알림 중계 + 피드 발행
    await deps.db.insert(auditLog).values({
      eventId: event.id,
      actor: { type: 'system', name: 'koth-auto-release' },
      action: 'hill.auto_released',
      before: {
        hillId: r.hill.id,
        ownerTeamId: r.state.ownerTeamId,
        heldSince: r.state.heldSince?.toISOString() ?? null,
      },
      after: {
        hillId: r.hill.id,
        ownerTeamId: null,
        heldSince: null,
        graceMin,
      },
    });
    if (releaseRules) {
      await relayRuleNotifications(
        deps,
        event.slug,
        event.id,
        releaseRules.notifications,
        now,
      );
    }
    await deps.publisher.publishFeedItem(event.slug, {
      at: now.toISOString(),
      kind: 'system',
      text: `${team ? team.slug : r.state.ownerTeamId} auto-released from hill "${r.hill.name}" (AFK grace ${graceMin}min)`,
      ...(team ? { teamSlug: team.slug } : {}),
    });

    results.push({
      hillId: r.hill.id,
      hillName: r.hill.name,
      ownerTeamId: r.state.ownerTeamId,
      settledEvents: settled,
    });
  }
  return results;
}

// ─────────────────────────────────────────────
// 라우트 플러그인
// ─────────────────────────────────────────────

/** 저장할 토큰 최대 개수 (hill.config.tokens 캡 — 무한 성장 방지) */
const MAX_STORED_TOKENS = 50;

/**
 * KoTH 언덕 라우트 — 이벤트 스코프 CRUD + 캡처.
 * challenges.ts와 동일 패턴: 팩토리가 FastifyPluginAsync를 반환하고
 * 앱이 `/api` prefix로 등록한다.
 */
export function hillsRoutes(deps: AppDeps, options: AppOptions): FastifyPluginAsync {
  const { db } = deps;

  /** 언덕 상태 행 조회 (없으면 null — 방어) */
  async function loadState(hillId: string): Promise<HillStateRow | null> {
    const [row] = await db
      .select()
      .from(hillStates)
      .where(eq(hillStates.hillId, hillId));
    return row ?? null;
  }

  /** 언덕 + 상태 + 소유 팀 응답 DTO */
  async function hillWithState(hill: HillRow): Promise<HillWithState> {
    const [joined] = await db
      .select({ state: hillStates, owner: teams })
      .from(hills)
      .leftJoin(hillStates, eq(hillStates.hillId, hills.id))
      .leftJoin(teams, eq(teams.id, hillStates.ownerTeamId))
      .where(eq(hills.id, hill.id));
    return {
      ...mapHill(hill),
      state: joined?.state ? mapHillState(joined.state) : defaultHillState(hill),
      ownerTeam: joined?.owner
        ? { id: joined.owner.id, slug: joined.owner.slug, name: joined.owner.name }
        : null,
    };
  }

  return async function hillsPlugin(app: FastifyInstance) {
    /** 언덕 해석 — 이벤트 스코프에서 hillId 조회, 없으면 404 */
    async function findHill(eventId: string, hillId: string): Promise<HillRow> {
      const row = await db.query.hills.findFirst({
        where: and(
          eq(hills.eventId, eventId),
          // 비-uuid 파라미터의 22P02를 피하기 위해 id를 text로 캐스팅
          sql`${hills.id}::text = ${hillId}`,
        ),
      });
      if (!row) throw app.httpErrors.notFound(`Hill not found: ${hillId}`);
      return row;
    }
    // POST /api/events/:slug/hills — 언덕 생성
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/hills',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const parsed = createHillSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;
        const eventConfig = event.config as EventConfig;
        const config = withHillConfigDefaults(eventConfig, body.config);
        try {
          const [row] = await db
            .insert(hills)
            .values({
              eventId: event.id,
              name: body.name,
              description: body.description ?? null,
              captureCondition: body.captureCondition,
              holdRatePerSec:
                body.holdRatePerSec ?? eventConfig.koth?.holdRatePerSec ?? 1,
              maxOwners: body.maxOwners ?? 1,
              config,
              status: 'active',
            })
            .returning();
          // 초기 상태 행 — 소유자 없음, 캡처 0회
          await db.insert(hillStates).values({
            hillId: row.id,
            ownerTeamId: null,
            heldSince: null,
            capturedCount: 0,
            updatedAt: new Date(),
          });
          await db.insert(auditLog).values({
            eventId: event.id,
            actor: { type: 'user', id: user.id, name: user.displayName },
            action: 'hill.created',
            after: {
              hillId: row.id,
              name: row.name,
              captureCondition: row.captureCondition,
              holdRatePerSec: row.holdRatePerSec,
            },
          });
          return reply.code(201).send(mapHill(row));
        } catch (err) {
          if ((err as { code?: string }).code === '23505') {
            throw app.httpErrors.conflict(
              `Hill name already exists in this event: ${body.name}`,
            );
          }
          throw err;
        }
      },
    );

    // GET /api/events/:slug/hills — 공개 읽기 (관전 모드)
    // L5 수정: 단일 LEFT JOIN (hill + hill_states + teams) — 언덕 수만큼의
    // N+1 쿼리를 제거한다 (services.ts 리스트 라우트와 동일 패턴).
    app.get<{ Params: { slug: string } }>(
      '/events/:slug/hills',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404 (서브리지소트 공개 읽기 게이트)
        assertEventReadable(app, req.user, event);
        const rows = await db
          .select({ hill: hills, state: hillStates, owner: teams })
          .from(hills)
          .leftJoin(hillStates, eq(hillStates.hillId, hills.id))
          .leftJoin(teams, eq(teams.id, hillStates.ownerTeamId))
          .where(eq(hills.eventId, event.id))
          .orderBy(asc(hills.createdAt));
        const hillsOut: HillWithState[] = rows.map((r) => ({
          ...mapHill(r.hill),
          state: r.state ? mapHillState(r.state) : defaultHillState(r.hill),
          ownerTeam: r.owner
            ? { id: r.owner.id, slug: r.owner.slug, name: r.owner.name }
            : null,
        }));
        return { hills: hillsOut };
      },
    );

    // GET /api/events/:slug/hills/:hillId — 공개 읽기 (언덕 상세 + 라이브 상태)
    app.get<{ Params: { slug: string; hillId: string } }>(
      '/events/:slug/hills/:hillId',
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        // M4 — draft 이벤트는 비라이터에게 404
        assertEventReadable(app, req.user, event);
        const hill = await findHill(event.id, req.params.hillId);
        return hillWithState(hill);
      },
    );

    // PATCH /api/events/:slug/hills/:hillId — holdRatePerSec/config 갱신
    app.patch<{ Params: { slug: string; hillId: string } }>(
      '/events/:slug/hills/:hillId',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const hill = await findHill(event.id, req.params.hillId);
        const parsed = patchHillSchema.safeParse(req.body);
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;
        const updates: Partial<typeof hills.$inferInsert> = {};
        if (body.holdRatePerSec !== undefined) {
          updates.holdRatePerSec = body.holdRatePerSec;
        }
        // 중첩 부분 패치 — 기존 config에 deep-merge (배열은 치환)
        if (body.config !== undefined) {
          updates.config = deepMergeConfig(
            hill.config as Record<string, unknown>,
            body.config as z.infer<typeof hillConfigSchema>,
          );
        }
        if (body.status !== undefined) {
          updates.status = body.status;
        }
        // 빈 패치(no-op) — 변경 컬럼이 없으면 UPDATE를 실행하지 않는다
        // (services.ts와 동일 가드 — 빈 SET의 invalid SQL 500 방지, 코드 리뷰 M1)
        if (Object.keys(updates).length === 0) {
          return mapHill(hill);
        }
        const [updated] = await db
          .update(hills)
          .set(updates)
          .where(eq(hills.id, hill.id))
          .returning();
        if (!updated) throw app.httpErrors.notFound(`Hill not found: ${hill.id}`);
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'hill.updated',
          before: {
            hillId: hill.id,
            holdRatePerSec: hill.holdRatePerSec,
            config: hill.config,
          },
          after: {
            hillId: updated.id,
            holdRatePerSec: updated.holdRatePerSec,
            config: updated.config,
          },
        });
        return mapHill(updated);
      },
    );

    // POST /api/events/:slug/hills/:hillId/capture — 캡처 판정 + 소유권 이전
    app.post<{ Params: { slug: string; hillId: string } }>(
      '/events/:slug/hills/:hillId/capture',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        const hill = await findHill(event.id, req.params.hillId);
        const parsed = captureSchema.safeParse(req.body ?? {});
        if (!parsed.success) throw badRequest(app, parsed.error);

        // 게이트: 언덕 active + 이벤트 live/published (제출 플로우와 동일)
        if (hill.status !== 'active') {
          throw app.httpErrors.conflict(
            `Hill is not active (current: ${hill.status})`,
          );
        }
        if (!isSubmittableStatus(event.status)) {
          throw app.httpErrors.conflict(
            `Captures are accepted only when the event is live or published (current: ${event.status})`,
          );
        }

        // 호출자는 이벤트 멤버여야 한다 (팀 소속은 조건별로 해석)
        const userTeams = await findUserTeamsInEvent(db, user.id, event.id);
        if (userTeams.length === 0) {
          throw app.httpErrors.forbidden(
            'You must join a team in this event before capturing',
          );
        }

        // 팀당 캡처 레이트 리밋 (M-2 — H2 공통 헬퍼 rateLimitHit:
        // INCR + EXPIRE 60s, 초과 시 429 + Retry-After + 감사).
        // 키는 호출 팀 기준 — 다중 계정/IP의 캡처 스팸을 팀 단위로 제한한다.
        const rlKey = `rl:${event.id}:${userTeams[0].team.id}:captures`;
        const rlLimit =
          ((event.config as EventConfig).koth as {
            rateLimits?: { capturesPerMinPerTeam?: number };
          } | undefined)?.rateLimits?.capturesPerMinPerTeam ??
          DEFAULT_CAPTURES_PER_MIN_PER_TEAM;
        const rl = await rateLimitHit(deps.redis, rlKey, rlLimit);
        if (!rl.allowed) {
          await db.insert(auditLog).values({
            eventId: event.id,
            actor: { type: 'user', id: user.id, name: user.displayName },
            action: 'hill.rate_limited',
            after: {
              teamId: userTeams[0].team.id,
              hillId: hill.id,
              count: rl.count,
              limit: rlLimit,
            },
          });
          reply.header('Retry-After', String(rl.retryAfterSec));
          throw app.httpErrors.tooManyRequests('Capture rate limit exceeded');
        }

        const now = new Date();
        const eventConfig = event.config as EventConfig;
        const condition = hill.captureCondition as Hill['captureCondition'];
        let teamId: string;
        let teamSlug: string;
        let evaluation: ReturnType<typeof evaluateCapture>;

        if (condition?.type === 'flag_submit') {
          // 호출자의 팀이 캡처 — 플래그는 참조 문제의 config.flag로 검증
          const team = userTeams[0].team;
          teamId = team.id;
          teamSlug = team.slug;
          const challenge = await db.query.challenges.findFirst({
            where: and(
              eq(challenges.id, condition.challengeId),
              eq(challenges.eventId, event.id),
            ),
          });
          if (!challenge) {
            throw app.httpErrors.conflict(
              `Capture condition references a missing challenge: ${condition.challengeId}`,
            );
          }
          if (parsed.data.flag === undefined) {
            throw app.httpErrors.badRequest(
              'flag is required for flag_submit capture',
            );
          }
          const validation = deps.jeopardyEngine.validateFlag({
            flag: (challenge.config as ChallengeConfig).flag,
            submitted: parsed.data.flag,
            normalization: eventConfig.jeopardy?.flagNormalization ?? {
              trim: true,
              caseInsensitive: false,
            },
            teamSlug: team.slug,
            challengeSlug: challenge.slug,
            eventSecret: options.eventFlagSecret,
          });
          evaluation = evaluateCapture(condition, {
            flagSubmission: {
              correct: validation.correct,
              normalized: validation.normalized,
            },
          });
        } else if (condition?.type === 'service_healthy') {
          // 소유 팀 = 참조 서비스의 팀 (호출자는 트리거만)
          const service = await db.query.services.findFirst({
            where: and(
              eq(services.id, condition.serviceId),
              eq(services.eventId, event.id),
            ),
          });
          if (!service) {
            throw app.httpErrors.conflict(
              `Capture condition references a missing service: ${condition.serviceId}`,
            );
          }
          const team = await db.query.teams.findFirst({
            where: eq(teams.id, service.teamId),
          });
          if (!team) {
            throw app.httpErrors.conflict(
              `Service team not found for service: ${service.id}`,
            );
          }
          teamId = team.id;
          teamSlug = team.slug;
          evaluation = evaluateCapture(condition, {
            service: {
              status: service.status,
              lastCheckOk: service.lastCheckOk,
            },
          });
        } else {
          // 알 수 없는 조건 타입 (런타임 우회) — 엔진이 미캡처로 판정
          evaluation = evaluateCapture(condition, {});
          const team = userTeams[0].team;
          teamId = team.id;
          teamSlug = team.slug;
        }

        const state = await loadState(hill.id);

        // 미캡처 — 판정 근거와 현재 상태를 반환 (200, 오류 아님)
        if (!evaluation.captured) {
          return {
            captured: false,
            reason: evaluation.reason,
            hill: mapHill(hill),
            state: state ? mapHillState(state) : defaultHillState(hill),
            scoringEvents: [],
          } satisfies CaptureHillResponse;
        }

        // 같은 팀 재캡처는 no-op (점수 그라인딩 방지)
        if (state?.ownerTeamId === teamId) {
          throw app.httpErrors.conflict(
            'Hill is already owned by this team',
          );
        }

        const cfg = resolveHillConfig(eventConfig, hill.config as Record<string, unknown>);

        // 이전 홀더의 홀딩 점수 정산 (KOTH_HOLD — 엔진 배칭 창 모델) — 순수 계산
        const settleDrafts: ScoringEventDraft[] = [];
        if (state?.ownerTeamId && state.ownerTeamId !== teamId && state.heldSince) {
          settleDrafts.push(
            ...computeHoldPointsEvents({
              eventId: event.id,
              hillId: hill.id,
              teamId: state.ownerTeamId,
              holdRatePerSec: hill.holdRatePerSec,
              heldSince: state.heldSince,
              now,
              lastCreditedAt: null,
            }),
          );
        }

        // 소유권 이전 + 토큰 쓰기 원자화 (코드 리뷰 L8 / 수정 13) — 트랜잭션
        // 경계: 동시 캡처의 hill_states upsert와 토큰 config 쓰기가 직렬화된다.
        // 원장 append는 트랜잭션 밖(멱등 — UNIQUE 키 dedup으로 안전).
        const { updatedState, issuedToken } = await db.transaction(async (tx) => {
          // 토큰 병합을 위해 트랜잭션 내 언덕 행 재읽기 — 동시 캡처의 토큰
          // 쓰기 손실(read-modify-write 경합)을 줄인다.
          // 동시성 M3: SELECT ... FOR UPDATE로 행을 선점한다 — 일반 SELECT는
          // READ COMMITTED에서 행을 잠그지 않아 두 동시 캡처가 각자 다른
          // base config로 통째 UPDATE → 먼저 커밋된 토큰이 유실될 수 있다.
          // 행 잠금은 동시 캡처의 config read-modify-write를 직렬화한다.
          const [fresh] = await tx
            .select()
            .from(hills)
            .where(eq(hills.id, hill.id))
            .for('update');
          const baseConfig = (fresh?.config ??
            hill.config) as Record<string, unknown>;

          // 캡처 토큰 발급 (tokenEnabled) — 발급 팀에 바인딩 (FR-K7)
          let token: CaptureTokenDto | undefined;
          if (cfg.tokenEnabled) {
            const issuedAt = now;
            const expiresAt = new Date(now.getTime() + cfg.ttlSec * 1000);
            token = {
              id: randomUUID(),
              teamId,
              issuedAt: issuedAt.toISOString(),
              expiresAt: expiresAt.toISOString(),
              bonus: cfg.bonus,
            };
            // 토큰은 발급 팀(teamId)에서 직접 구성되므로 바인딩(FR-K7)은
            // 구조적으로 성립한다 — 이전 validateTokenOwnership 체크는
            // 항진(tautological)이라 제거 (L7). 엔진 함수는 제출 시점
            // 검증용으로 export 유지된다.
            const storedTokens = [
              ...(Array.isArray(baseConfig.tokens)
                ? (baseConfig.tokens as CaptureTokenDto[])
                : []),
              token,
            ].slice(-MAX_STORED_TOKENS);
            await tx
              .update(hills)
              .set({ config: { ...baseConfig, tokens: storedTokens } })
              .where(eq(hills.id, hill.id));
          }

          // 소유권 이전 — capturedCount 원자적 증가 (업서트로 상태 행 부재 방어)
          const [updatedState] = await tx
            .insert(hillStates)
            .values({
              hillId: hill.id,
              ownerTeamId: teamId,
              heldSince: now,
              capturedCount: 1,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: hillStates.hillId,
              set: {
                ownerTeamId: teamId,
                heldSince: now,
                capturedCount: sql`${hillStates.capturedCount} + 1`,
                updatedAt: now,
              },
            })
            .returning();
          return { updatedState, issuedToken: token };
        });

        // 만료 토큰 보너스 평가 (발급 직후엔 통상 빈 배열 — 멱등 안전)
        const tokenDrafts: ScoringEventDraft[] = issuedToken
          ? computeCaptureTokenEvents({
              eventId: event.id,
              hillId: hill.id,
              teamId: issuedToken.teamId,
              token: {
                id: issuedToken.id,
                issuedAt: new Date(issuedToken.issuedAt),
                expiresAt: new Date(issuedToken.expiresAt),
                bonus: issuedToken.bonus,
              },
              now,
              config: {
                enabled: cfg.tokenEnabled,
                ttlSec: cfg.ttlSec,
                bonus: cfg.bonus,
              },
            })
          : [];

        // hill_captured 규칙 트리거 (M4 T7 — hills.ts 헤더에 의도된 와이어링):
        // 점수 규칙을 평가하고 규칙 초안을 동일 배치에 병합한다(원자 append 1회
        // 유지). 결정적 uniqueRef — 재시도 시 원장 dedup. 규칙 없으면 생략.
        const captureRules =
          ((event.scoringRules ?? []) as ScoringRule[]).length === 0
            ? null
            : await deps.rulesEvaluator(event.scoringRules as ScoringRule[], {
                trigger: 'hill_captured',
                subject: {
                  eventId: event.id,
                  teamId,
                  teamSlug,
                  hillId: hill.id,
                  hillName: hill.name,
                  uniqueRef: `hill_capture:${hill.id}:${teamId}:${now.toISOString()}`,
                },
                context: {
                  eventId: event.id,
                  startsAt: event.startsAt
                    ? event.startsAt.toISOString()
                    : null,
                  now: now.toISOString(),
                },
              });

        // 원장 append + 리더보드 반영/발행 (배칭 1회 — H1 공통 헬퍼) —
        // 정산 + 토큰 보너스 + 규칙 초안
        const scoringEvents = await persistAndPublishScoringEvents(
          deps,
          event.id,
          event.slug,
          [...settleDrafts, ...tokenDrafts, ...(captureRules?.events ?? [])],
        );

        // 규칙 알림 중계 (feed/announcement — submissions.ts 패턴)
        if (captureRules) {
          await relayRuleNotifications(
            deps,
            event.slug,
            event.id,
            captureRules.notifications,
            now,
          );
        }

        // 감사 로그
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'hill.captured',
          before: {
            hillId: hill.id,
            ownerTeamId: state?.ownerTeamId ?? null,
            capturedCount: state?.capturedCount ?? 0,
          },
          after: {
            hillId: hill.id,
            ownerTeamId: teamId,
            capturedCount: updatedState?.capturedCount ?? 1,
            reason: evaluation.reason,
            ...(issuedToken ? { token: issuedToken } : {}),
          },
        });

        // 피드 발행 (캡처 소유권 변경 — 리더보드는 위 배칭에서 발행됨)
        await deps.publisher.publishFeedItem(event.slug, {
          at: now.toISOString(),
          kind: 'system',
          text: `${teamSlug} captured hill "${hill.name}"`,
          teamSlug,
        });

        return {
          captured: true,
          reason: evaluation.reason,
          hill: mapHill(hill),
          state: updatedState
            ? mapHillState(updatedState)
            : defaultHillState(hill),
          scoringEvents,
          ...(issuedToken ? { token: issuedToken } : {}),
        } satisfies CaptureHillResponse;
      },
    );

    // DELETE /api/events/:slug/hills/:hillId — 언덕 은퇴 (소프트 삭제)
    app.delete<{ Params: { slug: string; hillId: string } }>(
      '/events/:slug/hills/:hillId',
      { preHandler: requireAuth(app) },
      async (req, reply) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const hill = await findHill(event.id, req.params.hillId);
        await db
          .update(hills)
          .set({ status: 'retired' })
          .where(eq(hills.id, hill.id));
        await db.insert(auditLog).values({
          eventId: event.id,
          actor: { type: 'user', id: user.id, name: user.displayName },
          action: 'hill.retired',
          before: { hillId: hill.id, status: hill.status },
          after: { hillId: hill.id, status: 'retired' },
        });
        return reply.code(204).send();
      },
    );
  };
}

/**
 * 편의 래퍼 — buildApp 외부(테스트/스크립트)에서 hills 라우트를 등록한다.
 * 사용법: `registerHillsRoutes(app, deps, options)` (buildApp과는 동일하게
 * `/api` prefix로 등록된다).
 */
export function registerHillsRoutes(
  app: FastifyInstance,
  deps: AppDeps,
  options: AppOptions,
): void {
  void app.register(hillsRoutes(deps, options), { prefix: '/api' });
}