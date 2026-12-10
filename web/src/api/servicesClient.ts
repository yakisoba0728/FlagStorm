/**
 * A&D 서비스 API 클라이언트 — client.ts의 공용 jsonRequest를 사용한다
 * (상대 `/api` 경로, 쿠키 세션, JSON 본문, 오류 정규화).
 *
 * 서버 계약 (server/src/api/services.ts):
 * - GET  /api/events/:slug/services          → {services:[...]} (팀 정보 포함)
 * - POST /api/events/:slug/services          → Service (201)
 * - GET  /api/events/:slug/services/:id      → Service (이름 또는 uuid)
 * - PATCH /api/events/:slug/services/:id     → Service (deep-merge)
 * - POST /api/events/:slug/services/:id/restart → Service
 * - DELETE /api/events/:slug/services/:id    → 204
 * - POST /api/events/:slug/services/:id/attacks → AttackSubmissionResponse
 */
import type {
  HealthCheckConfig,
  ScoringEvent,
  Service,
  ServiceBundle,
  ServiceProtocol,
} from '@flagstorm/shared';
import { jsonRequest } from './client';

/** 서버 응답: 공유 Service 엔티티 + 소유 팀 정보 (조인 파생 필드) */
export interface AdService extends Service {
  teamSlug?: string;
  teamName?: string;
}

/** GET /api/events/:slug/services — {services:[...]} 래핑 */
export interface ListServicesResponse {
  services: AdService[];
}

/** POST /api/events/:slug/services 입력 (공유 CreateServiceRequest와 동일 형태) */
export interface CreateServiceInput {
  name: string;
  protocol: ServiceProtocol;
  internalPort: number;
  healthcheck?: Partial<HealthCheckConfig>;
  weights?: { attack?: number; defense?: number };
  bundle?: ServiceBundle;
}

/** PATCH /api/events/:slug/services/:id 입력 (부분 — 서버가 deep-merge) */
export interface PatchServiceInput {
  weights?: { attack?: number; defense?: number };
  healthcheck?: Partial<HealthCheckConfig>;
}

/** POST .../attacks 입력 — 멱등성 키는 재시도 안전 (crypto.randomUUID 권장) */
export interface SubmitAttackInput {
  idempotencyKey: string;
  /** 공격 근거/플래그 원문 */
  payload: string;
  /** 공격 기본 점수 (서버 기본 100) */
  basePoints?: number;
}

/** POST .../attacks 응답 — 신규 채점 201 / 멱등 재전송 200 (동일 형태) */
export interface AttackSubmissionResponse {
  scoringEvents: ScoringEvent[];
  attack: {
    targetServiceId: string;
    targetServiceName: string;
    targetTeamId: string;
    basePoints: number;
    weight: number;
    pointsAwarded: number;
  };
  teamScoreAfter: number;
}

/** A&D 서비스 API — client.ts의 api 객체와 동일 스타일 */
export const adApi = {
  /** 서버 응답 {services:[...]} 언랩 */
  async listServices(slug: string): Promise<AdService[]> {
    const res = await jsonRequest<ListServicesResponse>(
      'GET',
      `/events/${encodeURIComponent(slug)}/services`,
    );
    return res.services;
  },
  /** :id는 서비스 이름 또는 uuid 모두 허용 (서버 계약) */
  getService(slug: string, id: string): Promise<AdService> {
    return jsonRequest<AdService>(
      'GET',
      `/events/${encodeURIComponent(slug)}/services/${encodeURIComponent(id)}`,
    );
  },
  createService(slug: string, input: CreateServiceInput): Promise<AdService> {
    return jsonRequest<AdService>('POST', `/events/${encodeURIComponent(slug)}/services`, input);
  },
  updateService(slug: string, id: string, patch: PatchServiceInput): Promise<AdService> {
    return jsonRequest<AdService>(
      'PATCH',
      `/events/${encodeURIComponent(slug)}/services/${encodeURIComponent(id)}`,
      patch,
    );
  },
  restartService(slug: string, id: string): Promise<AdService> {
    return jsonRequest<AdService>(
      'POST',
      `/events/${encodeURIComponent(slug)}/services/${encodeURIComponent(id)}/restart`,
    );
  },
  /** 서버는 204 No Content (빈 본문) */
  async deleteService(slug: string, id: string): Promise<void> {
    await jsonRequest<unknown>(
      'DELETE',
      `/events/${encodeURIComponent(slug)}/services/${encodeURIComponent(id)}`,
    );
  },
  submitAttack(
    slug: string,
    serviceId: string,
    input: SubmitAttackInput,
  ): Promise<AttackSubmissionResponse> {
    return jsonRequest<AttackSubmissionResponse>(
      'POST',
      `/events/${encodeURIComponent(slug)}/services/${encodeURIComponent(serviceId)}/attacks`,
      input,
    );
  },
};