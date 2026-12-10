/**
 * 하이브리드 페이즈 API 클라이언트 — 서버 server/src/api/phases.ts 라우트 계약
 * (M4 T8). hillsClient.ts와 동일한 fetch 관례(상대 `/api` 경로, credentials:
 * include, JSON 본문, normalizeError 오류 정규화)를 사용한다.
 */
import type {
  LeaderboardResponse,
  Phase,
  PhaseSnapshot,
  PhaseTransitionAction,
  PhaseTransitionResponse,
} from '@flagstorm/shared';
import { jsonRequest } from './client';

// ─────────────────────────────────────────────
// 요청/응답 DTO (서버 phases.ts와 계약)
// ─────────────────────────────────────────────

/** PUT /events/:slug/phases 항목 입력 (phaseInputSchema와 동일 형태) */
export interface PhaseInput {
  slug: string;
  name: string;
  mode: Phase['mode'];
  order: number;
  config?: Phase['config'];
  scheduledStartAt?: string | null;
  scheduledEndAt?: string | null;
}

/** GET /events/:slug/phases/:phaseId/leaderboard 응답 — LeaderboardResponse 확장 */
export interface PhaseLeaderboardResponse extends LeaderboardResponse {
  phaseId: string;
  phaseSlug: string;
}

// ─────────────────────────────────────────────
// fetch는 client.ts의 공용 jsonRequest 사용 (전 클라이언트 동일 관례)
// ─────────────────────────────────────────────

const eventPath = (slug: string): string => `/events/${encodeURIComponent(slug)}`;

/**
 * 하이브리드 페이즈 REST API.
 * 서버 응답의 {phases:[...]}/{snapshots:[...]} 래핑은 언랩하고 도메인 타입을
 * 그대로 반환한다.
 */
export const phasesApi = {
  /** GET /phases — 서버 응답 {phases:[...]} 언랩 */
  async listPhases(slug: string): Promise<Phase[]> {
    const res = await jsonRequest<{ phases: Phase[] }>(
      'GET',
      `${eventPath(slug)}/phases`,
    );
    return res.phases;
  },
  /** PUT /phases — 페이즈 목록 교체 (드래프트 계열 이벤트만, 409 가능) */
  async replacePhases(slug: string, phases: PhaseInput[]): Promise<Phase[]> {
    const res = await jsonRequest<{ phases: Phase[] }>(
      'PUT',
      `${eventPath(slug)}/phases`,
      { phases },
    );
    return res.phases;
  },
  /** POST /phases/:phaseId/transition — 수동 전이 (FR-H3) */
  transitionPhase(
    slug: string,
    phaseId: string,
    action: PhaseTransitionAction,
  ): Promise<PhaseTransitionResponse> {
    return jsonRequest<PhaseTransitionResponse>(
      'POST',
      `${eventPath(slug)}/phases/${encodeURIComponent(phaseId)}/transition`,
      { action },
    );
  },
  /** GET /phases/:phaseId/snapshots — 서버 응답 {snapshots:[...]} 언랩 (FR-H6 불변) */
  async listSnapshots(slug: string, phaseId: string): Promise<PhaseSnapshot[]> {
    const res = await jsonRequest<{ snapshots: PhaseSnapshot[] }>(
      'GET',
      `${eventPath(slug)}/phases/${encodeURIComponent(phaseId)}/snapshots`,
    );
    return res.snapshots;
  },
  /** GET /phases/:phaseId/leaderboard — 페이즈별 리더보드 (M4 §5.3) */
  getPhaseLeaderboard(slug: string, phaseId: string): Promise<PhaseLeaderboardResponse> {
    return jsonRequest<PhaseLeaderboardResponse>(
      'GET',
      `${eventPath(slug)}/phases/${encodeURIComponent(phaseId)}/leaderboard`,
    );
  },
};