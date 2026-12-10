/**
 * KoTH 언덕 API 클라이언트 — 서버 server/src/api/hills.ts 라우트 계약.
 * client.ts의 공용 `jsonRequest`(상대 `/api` 경로, credentials: include,
 * JSON 본문, 오류 정규화)를 사용한다.
 */
import type { Hill, HillState, ScoringEvent } from '@flagstorm/shared';
import { jsonRequest } from './client';

// ─────────────────────────────────────────────
// 응답 DTO (서버 hills.ts와 계약)
// ─────────────────────────────────────────────

/** 언덕 소유 팀 요약 */
export interface HillOwner {
  id: string;
  slug: string;
  name: string;
}

/** 언덕 + 현재 상태 + 소유 팀 (목록/상세 응답) */
export interface HillWithState extends Hill {
  state: HillState;
  ownerTeam: HillOwner | null;
}

/** GET /events/:slug/hills — 서버는 {hills:[...]}로 래핑 */
export interface ListHillsResponse {
  hills: HillWithState[];
}

/** 캡처 토큰 DTO */
export interface CaptureTokenDto {
  id: string;
  teamId: string;
  issuedAt: string;
  expiresAt: string;
  bonus: number;
}

/** POST /events/:slug/hills/:hillId/capture 응답 */
export interface CaptureHillResponse {
  captured: boolean;
  reason: string;
  hill: Hill;
  state: HillState;
  scoringEvents: ScoringEvent[];
  token?: CaptureTokenDto;
}

/** 언덕 KoTH 설정 입력 (부분) */
export interface HillConfigInput {
  tokenEnabled?: boolean;
  ttlSec?: number;
  bonus?: number;
  rotation?: { enabled?: boolean; intervalMin?: number };
}

/** POST /events/:slug/hills 요청 본문 (CreateHillRequest와 동일 형태) */
export interface CreateHillInput {
  name: string;
  description?: string;
  captureCondition: Hill['captureCondition'];
  holdRatePerSec?: number;
  maxOwners?: number;
  config?: HillConfigInput;
}

/** PATCH /events/:slug/hills/:hillId 요청 본문 */
export interface UpdateHillInput {
  holdRatePerSec?: number;
  config?: HillConfigInput;
}

// ─────────────────────────────────────────────
// fetch는 client.ts의 공용 jsonRequest 사용 (전 클라이언트 동일 관례)
// ─────────────────────────────────────────────

const eventPath = (slug: string): string => `/events/${encodeURIComponent(slug)}`;

/**
 * KoTH 언덕 REST API.
 * 서버 응답의 {hills:[...]} 래핑은 언랩하고 도메인 타입을 그대로 반환한다.
 */
export const hillsApi = {
  /** 서버 응답 {hills:[...]} 언랩 */
  async listHills(slug: string): Promise<HillWithState[]> {
    const res = await jsonRequest<ListHillsResponse>('GET', `${eventPath(slug)}/hills`);
    return res.hills;
  },
  getHill(slug: string, hillId: string): Promise<HillWithState> {
    return jsonRequest<HillWithState>(
      'GET',
      `${eventPath(slug)}/hills/${encodeURIComponent(hillId)}`,
    );
  },
  createHill(slug: string, input: CreateHillInput): Promise<Hill> {
    return jsonRequest<Hill>('POST', `${eventPath(slug)}/hills`, input);
  },
  updateHill(slug: string, hillId: string, patch: UpdateHillInput): Promise<Hill> {
    return jsonRequest<Hill>(
      'PATCH',
      `${eventPath(slug)}/hills/${encodeURIComponent(hillId)}`,
      patch,
    );
  },
  /** 서버는 204 No Content (빈 본문) */
  async retireHill(slug: string, hillId: string): Promise<void> {
    await jsonRequest<unknown>(
      'DELETE',
      `${eventPath(slug)}/hills/${encodeURIComponent(hillId)}`,
    );
  },
  /** 캡처 — flag_submit 조건은 {flag}, service_healthy는 {} 전달 */
  captureHill(
    slug: string,
    hillId: string,
    input: { flag?: string } = {},
  ): Promise<CaptureHillResponse> {
    return jsonRequest<CaptureHillResponse>(
      'POST',
      `${eventPath(slug)}/hills/${encodeURIComponent(hillId)}/capture`,
      input,
    );
  },
};