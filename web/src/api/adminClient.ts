/**
 * 운영자(admin) API 클라이언트 — 서버 운영 라우트 계약.
 *
 * 백엔드(server-ops-backend)와 병렬 구현 중인 공유 계약에 맞춘 클라이언트.
 * phasesClient.ts와 동일한 fetch 관례(상대 `/api` 경로, credentials: include,
 * JSON 본문, normalizeError 오류 정규화)를 사용한다.
 *
 * 컴포넌트 테스트는 이 모듈의 함수를 fetch 스텁으로 목킹한다.
 */
import type {
  CreateChallengeRequest,
  Event,
  ScoringEvent,
  User,
  UserRole,
} from '@flagstorm/shared';
import { normalizeError } from './client';

// ─────────────────────────────────────────────
// 요청/응답 DTO (공유 계약)
// ─────────────────────────────────────────────

/** POST /events/:slug/admin/adjust-score 요청 본문 */
export interface AdjustScoreRequest {
  teamId: string;
  /** 조정 점수 — 음수(감점) 가능 */
  points: number;
  reason: string;
}

/**
 * POST /events/:slug/admin/adjust-score 응답.
 * 계약: {event, teamBalance}. teamBalance는 조정 후 팀 총점(숫자) — 백엔드
 * server/src/api/admin.ts의 teamBalance()가 숫자를 반환함을 확인. event는
 * 백엔드 현재 채점 이벤트(ScoringEvent)를 반환하나 UI는 teamBalance만 사용한다.
 */
export interface AdjustScoreResponse {
  event: Event | ScoringEvent;
  teamBalance: number;
}

/** GET /events/:slug/audit 감사 로그 항목 (FR-O4) */
export interface AuditEntry {
  id: string;
  createdAt: string;
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/** GET /events/:slug/audit 쿼리 파라미터 */
export interface AuditQuery {
  limit?: number;
  offset?: number;
  actor?: string;
  action?: string;
}

/** GET /events/:slug/audit 응답 */
export interface AuditResponse {
  entries: AuditEntry[];
  total: number;
}

/** 백업 스냅샷 (FR-O5). 계약은 {snapshot}/{snapshots} — 최소 필드만 단정한다. */
export interface BackupSnapshot {
  id: string;
  createdAt: string;
  /** 선택 필드 — 서버가 제공하면 라벨로 표시 */
  label?: string;
}

/** 가져오기 결과 카운트 — 이벤트 JSON 가져오기 및 문제 대량 가져오기 공용 */
export interface ImportCounts {
  imported: number;
  skipped: number;
  upserted: number;
}

/**
 * 서버 import 응답의 원본 형태. 백엔드(server/src/api/import.ts)는
 * `upserted`를 배열({slug, action}[])로 반환한다 — 클라이언트에서 카운트로
 * 정규화한다 (호환을 위해 숫자 반환도 허용).
 */
interface RawImportResponse {
  imported: number;
  skipped: number;
  upserted: number | Array<{ slug: string; action: string }>;
}

/** 원본 import 응답을 표시용 카운트(ImportCounts)로 정규화 */
function toImportCounts(raw: RawImportResponse): ImportCounts {
  return {
    imported: raw.imported,
    skipped: raw.skipped,
    upserted: typeof raw.upserted === 'number' ? raw.upserted : raw.upserted.length,
  };
}

/** 운영 통계 대시보드 (FR-O3) */
export interface StatsResponse {
  /** 시간 버킷별 제출 강도 */
  submissionIntensity: Array<{ bucket: string; count: number }>;
  /** 문제별 풀이율 */
  solveRate: {
    overall: number;
    byChallenge: Array<{
      challengeId: string;
      title: string;
      attempts: number;
      solves: number;
      rate: number;
    }>;
  };
  /** 카테고리별 분포 */
  categoryDistribution: Array<{
    category: string;
    challengeCount: number;
    solveCount: number;
  }>;
}

// ─────────────────────────────────────────────
// fetch 래퍼 (client.ts request와 동일 관례)
// ─────────────────────────────────────────────

async function adminRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    throw normalizeError(res.status, parsed);
  }
  return parsed as T;
}

const eventPath = (slug: string): string => `/events/${encodeURIComponent(slug)}`;

/** 감사 로그 쿼리를 URLSearchParams 문자열로 직렬화 (빈 값 제외) */
function buildAuditQuery(query: AuditQuery): string {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.offset !== undefined) params.set('offset', String(query.offset));
  if (query.actor) params.set('actor', query.actor);
  if (query.action) params.set('action', query.action);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/**
 * 운영자 REST API.
 * 서버 응답의 래핑({snapshots:[...]}, {user}, {restored})은 언랩하고
 * 도메인 타입을 그대로 반환한다.
 */
export const adminApi = {
  // 1. 수동 점수 조정
  adjustScore(slug: string, input: AdjustScoreRequest): Promise<AdjustScoreResponse> {
    return adminRequest<AdjustScoreResponse>(
      'POST',
      `${eventPath(slug)}/admin/adjust-score`,
      input,
    );
  },

  // 2. 감사 로그 조회 (FR-O4)
  getAudit(slug: string, query: AuditQuery = {}): Promise<AuditResponse> {
    return adminRequest<AuditResponse>(
      'GET',
      `${eventPath(slug)}/audit${buildAuditQuery(query)}`,
    );
  },

  // 3. 백업/복구 (FR-O5)
  /** POST /backup — 서버 응답 {snapshot} 언랩 */
  async createBackup(slug: string): Promise<BackupSnapshot> {
    const res = await adminRequest<{ snapshot: BackupSnapshot }>(
      'POST',
      `${eventPath(slug)}/backup`,
    );
    return res.snapshot;
  },
  /** GET /backups — 서버 응답 {snapshots:[...]} 언랩 */
  async listBackups(slug: string): Promise<BackupSnapshot[]> {
    const res = await adminRequest<{ snapshots: BackupSnapshot[] }>(
      'GET',
      `${eventPath(slug)}/backups`,
    );
    return res.snapshots;
  },
  /**
   * POST /restore {snapshotId} — 복원 성공 여부만 반환 (컴포넌트는 resolve/reject로
   * 성패를 판단). 백엔드 실제 응답은 {snapshotId, imported, updated, skipped,
   * upserted, teamUpserts} 이므로 특정 필드에 의존하지 않는다.
   */
  async restoreBackup(slug: string, snapshotId: string): Promise<void> {
    await adminRequest<unknown>('POST', `${eventPath(slug)}/restore`, { snapshotId });
  },

  // 4. 이벤트 JSON 가져오기 (FR-P3 — 멱등 import)
  /** POST /import — 서버 upserted(배열|숫자)를 카운트로 정규화해 반환 */
  async importEvent(slug: string, json: unknown): Promise<ImportCounts> {
    const raw = await adminRequest<RawImportResponse>(
      'POST',
      `${eventPath(slug)}/import`,
      { json },
    );
    return toImportCounts(raw);
  },

  // 5. 역할 승격 (FR-U2) — 플랫폼 스코프 (이벤트 아님)
  /** GET /admin/users — 사용자 목록 (백엔드 확인 필요: 목록 엔드포인트) */
  async listUsers(): Promise<User[]> {
    const res = await adminRequest<{ users: User[] }>('GET', '/admin/users');
    return res.users;
  },
  /** PATCH /admin/users/:userId {role} — 서버 응답 {user} 언랩 */
  async updateUserRole(userId: string, role: UserRole): Promise<User> {
    const res = await adminRequest<{ user: User }>(
      'PATCH',
      `/admin/users/${encodeURIComponent(userId)}`,
      { role },
    );
    return res.user;
  },

  // 6. 통계 대시보드 (FR-O3)
  getStats(slug: string): Promise<StatsResponse> {
    return adminRequest<StatsResponse>('GET', `${eventPath(slug)}/stats`);
  },

  // 7. 문제 대량 가져오기 (CSV/JSON 파싱은 컴포넌트에서 수행)
  /** POST /challenges/import {challenges:[...]} — 이벤트 import와 동일 결과 형태로 가정 */
  async importChallenges(
    slug: string,
    challenges: Array<Partial<CreateChallengeRequest>>,
  ): Promise<ImportCounts> {
    const raw = await adminRequest<RawImportResponse>(
      'POST',
      `${eventPath(slug)}/challenges/import`,
      { challenges },
    );
    return toImportCounts(raw);
  },
};