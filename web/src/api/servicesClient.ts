/**
 * A&D 서비스 API 클라이언트 — client.ts와 별도 파일 (통합 충돌 방지).
 * 요청 전송/오류 정규화는 client.ts의 내보낸 헬퍼(normalizeError)를 재사용한다.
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
import { normalizeError } from './client';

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

/** client.ts와 동일한 전송 헬퍼 (별도 파일 — client.ts 미수정 제약) */
async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown = text;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // JSON이 아니면 원문 유지
    }
  }
  if (!res.ok) {
    throw normalizeError(res.status, parsed);
  }
  return parsed as T;
}

/** A&D 서비스 API — client.ts의 api 객체와 동일 스타일 */
export const adApi = {
  /** 서버 응답 {services:[...]} 언랩 */
  async listServices(slug: string): Promise<AdService[]> {
    const res = await request<ListServicesResponse>(
      'GET',
      `/events/${encodeURIComponent(slug)}/services`,
    );
    return res.services;
  },
  /** :id는 서비스 이름 또는 uuid 모두 허용 (서버 계약) */
  getService(slug: string, id: string): Promise<AdService> {
    return request<AdService>(
      'GET',
      `/events/${encodeURIComponent(slug)}/services/${encodeURIComponent(id)}`,
    );
  },
  createService(slug: string, input: CreateServiceInput): Promise<AdService> {
    return request<AdService>('POST', `/events/${encodeURIComponent(slug)}/services`, input);
  },
  updateService(slug: string, id: string, patch: PatchServiceInput): Promise<AdService> {
    return request<AdService>(
      'PATCH',
      `/events/${encodeURIComponent(slug)}/services/${encodeURIComponent(id)}`,
      patch,
    );
  },
  restartService(slug: string, id: string): Promise<AdService> {
    return request<AdService>(
      'POST',
      `/events/${encodeURIComponent(slug)}/services/${encodeURIComponent(id)}/restart`,
    );
  },
  /** 서버는 204 No Content (빈 본문) */
  async deleteService(slug: string, id: string): Promise<void> {
    await request<unknown>(
      'DELETE',
      `/events/${encodeURIComponent(slug)}/services/${encodeURIComponent(id)}`,
    );
  },
  submitAttack(
    slug: string,
    serviceId: string,
    input: SubmitAttackInput,
  ): Promise<AttackSubmissionResponse> {
    return request<AttackSubmissionResponse>(
      'POST',
      `/events/${encodeURIComponent(slug)}/services/${encodeURIComponent(serviceId)}/attacks`,
      input,
    );
  },
};