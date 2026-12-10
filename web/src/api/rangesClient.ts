/**
 * Cyber Range API 클라이언트 — client.ts와 별도 파일 (통합 충돌 방지).
 * 요청 전송/오류 정규화는 client.ts의 내보낸 헬퍼(normalizeError)를 재사용한다.
 *
 * 서버 계약 (server/src/api/ranges.ts):
 * - GET  /api/events/:slug/range/templates        → {templates:[...]}
 * - POST /api/events/:slug/range/templates        → RangeTemplate (201)
 * - PATCH /api/range/templates/:id                → RangeTemplate (version++)
 * - POST /api/events/:slug/range/environments     → RangeEnvironment (201)
 * - GET  /api/events/:slug/range/environments     → {environments:[...]}
 * - GET  /api/range/environments/:id              → RangeEnvironment
 * - POST /api/range/environments/:id/actions      → RangeActionResponse
 */
import { normalizeError } from './client';

// ── 도메인 타입 (서버 m5-types.ts 미러 — Wave 2에서 shared로 프로모션 예정) ──

/** 노드 쿼터 (FR-C3) */
export interface RangeQuota {
  cpu?: string;
  memoryMb?: number;
  diskMb?: number;
}

/** 목표 완료 판정 */
export interface RangeObjectiveCheck {
  type: 'flag' | 'health' | 'manual';
}

/** 레인지 목표 */
export interface RangeObjective {
  id: string;
  title: string;
  points: number;
  check: RangeObjectiveCheck;
}

/** 토폴로지 노드 */
export interface RangeNode {
  name: string;
  image?: string;
  command?: string;
  ports?: Array<{ internal: number; protocol: 'http' | 'tcp' | 'udp' }>;
  healthcheck?: {
    type: 'http' | 'tcp';
    path?: string;
    expectStatus?: number;
    expectBody?: string;
    port?: number;
  };
  resources?: RangeQuota;
}

/** 레인지 템플릿 (서버 RangeTemplateView 미러) */
export interface RangeTemplate {
  id: string;
  eventId: string | null;
  slug: string;
  name: string;
  description: string | null;
  version: number;
  topology: RangeNode[];
  quotas: RangeQuota;
  objectives: RangeObjective[];
  status: 'draft' | 'published' | 'archived';
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 레인지 템플릿 생성 입력 */
export interface CreateRangeTemplateInput {
  slug: string;
  name: string;
  description?: string | null;
  topology: RangeNode[];
  quotas?: RangeQuota;
  objectives?: RangeObjective[];
}

/** 레인지 템플릿 부분 업데이트 입력 */
export interface PatchRangeTemplateInput {
  name?: string;
  description?: string | null;
  topology?: RangeNode[];
  quotas?: RangeQuota;
  objectives?: RangeObjective[];
  status?: 'draft' | 'published' | 'archived';
}

/** 레인지 라이프사이클 액션 (FR-C2) */
export type RangeEnvironmentAction =
  | 'start'
  | 'stop'
  | 'reset'
  | 'reset_latest'
  | 'snapshot'
  | 'destroy';

/** 목표 진행 상태 */
export interface RangeObjectiveProgress {
  id: string;
  title: string;
  points: number;
  completed: boolean;
}

/** 레인지 환경 (서버 RangeEnvironmentView 미러) */
export interface RangeEnvironment {
  instance: {
    id: string;
    eventId: string;
    teamId: string;
    provider: string;
    kind: string;
    status: string;
    endpoint: string | null;
    lastAccessedAt: string | null;
    createdAt: string;
  };
  template: {
    id: string;
    slug: string;
    name: string;
    version: number;
  } | null;
  specSnapshot: Record<string, unknown> | null;
  objectives: RangeObjectiveProgress[];
  rangeScore: number;
  /** 목록 응답의 조인 파생 필드 (팀 정보) */
  teamSlug?: string;
  teamName?: string;
}

/** 환경 생성 입력 */
export interface CreateRangeEnvironmentInput {
  templateId?: string;
  templateSlug?: string;
  name?: string;
}

/** 스냅샷 결과 */
export interface RangeSnapshotResult {
  ref: string;
  metadata: Record<string, unknown>;
}

/** 액션 응답 — snapshot 액션이면 snapshot 포함 */
export interface RangeActionResponse {
  action: RangeEnvironmentAction;
  environment: RangeEnvironment;
  snapshot?: RangeSnapshotResult;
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

/** 원시 본문 반환 헬퍼 (CSV 다운로드 등 비-JSON 응답용) */
export async function requestRaw(method: string, path: string): Promise<string> {
  const res = await fetch(`/api${path}`, { method, credentials: 'include' });
  const text = await res.text();
  if (!res.ok) {
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // 비-JSON 본문 유지
    }
    throw normalizeError(res.status, parsed);
  }
  return text;
}

/** 레인지 API — client.ts의 api 객체와 동일 스타일 */
export const rangeApi = {
  /** 서버 응답 {templates:[...]} 언랩 */
  async listTemplates(slug: string): Promise<RangeTemplate[]> {
    const res = await request<{ templates: RangeTemplate[] }>(
      'GET',
      `/events/${encodeURIComponent(slug)}/range/templates`,
    );
    return res.templates;
  },
  createTemplate(slug: string, input: CreateRangeTemplateInput): Promise<RangeTemplate> {
    return request<RangeTemplate>(
      'POST',
      `/events/${encodeURIComponent(slug)}/range/templates`,
      input,
    );
  },
  updateTemplate(id: string, patch: PatchRangeTemplateInput): Promise<RangeTemplate> {
    return request<RangeTemplate>(
      'PATCH',
      `/range/templates/${encodeURIComponent(id)}`,
      patch,
    );
  },
  /** 서버 응답 {environments:[...]} 언랩 (팀 정보 포함) */
  async listEnvironments(slug: string): Promise<RangeEnvironment[]> {
    const res = await request<{ environments: RangeEnvironment[] }>(
      'GET',
      `/events/${encodeURIComponent(slug)}/range/environments`,
    );
    return res.environments;
  },
  createEnvironment(
    slug: string,
    input: CreateRangeEnvironmentInput,
  ): Promise<RangeEnvironment> {
    return request<RangeEnvironment>(
      'POST',
      `/events/${encodeURIComponent(slug)}/range/environments`,
      input,
    );
  },
  getEnvironment(id: string): Promise<RangeEnvironment> {
    return request<RangeEnvironment>(
      'GET',
      `/range/environments/${encodeURIComponent(id)}`,
    );
  },
  actOnEnvironment(
    id: string,
    action: RangeEnvironmentAction,
  ): Promise<RangeActionResponse> {
    return request<RangeActionResponse>(
      'POST',
      `/range/environments/${encodeURIComponent(id)}/actions`,
      { action },
    );
  },
};