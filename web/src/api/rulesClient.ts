/**
 * 커스텀 채점 규칙 API 클라이언트 — 서버 server/src/api/rules.ts 라우트 계약
 * (M4 T8, FR-CU4 규칙 시뮬레이터). hillsClient.ts와 동일한 fetch 관례를 사용한다.
 *
 * 규칙 저장(CRUD)은 기존 PATCH /api/events/:slug (events.ts)가 담당한다 —
 * saveRules는 그 경로에 scoringRules만 실어 보내는 편의 메서드다.
 */
import type { RuleSimulateRequest, RuleSimulateResponse, ScoringRule } from '@flagstorm/shared';
import { normalizeError } from './client';

// ─────────────────────────────────────────────
// fetch 래퍼 (client.ts request와 동일 관례)
// ─────────────────────────────────────────────

async function rulesRequest<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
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

/**
 * 규칙 시뮬레이터 REST API — 순수 평가(영속화 없음)이 특징이다.
 * 응답의 suppressed에는 cycle/depth_limit/max_activations/max_points_per_hour
 * 억제 사유가 포함된다 (M4 §3.5.2/§3.5.3).
 */
export const rulesApi = {
  /** POST /rules/simulate — 규칙 시뮬레이션 (원장 미기록) */
  simulateRules(slug: string, request: RuleSimulateRequest): Promise<RuleSimulateResponse> {
    return rulesRequest<RuleSimulateResponse>(
      'POST',
      `${eventPath(slug)}/rules/simulate`,
      request,
    );
  },
  /**
   * PATCH /events/:slug — scoringRules만 교체 저장 (기존 이벤트 PATCH 경로 재사용).
   * 응답은 전체 Event (나머지 필드는 서버가 보존).
   */
  async saveRules(slug: string, rules: ScoringRule[]): Promise<unknown> {
    return rulesRequest('PATCH', eventPath(slug), { scoringRules: rules });
  },
};