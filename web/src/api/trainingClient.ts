/**
 * Training API 클라이언트 — client.ts의 공용 jsonRequest/rawRequest를
 * 사용한다 (상대 `/api` 경로, 쿠키 세션, JSON 본문, 오류 정규화).
 *
 * 서버 계약 (server/src/api/training.ts):
 * - GET  /api/events/:slug/training/paths               → {paths:[...]}
 * - POST /api/events/:slug/training/paths               → {path, paths}
 * - GET  /api/training/progress                         → TrainingProgressResponse
 * - POST /api/training/progress/:pathSlug/advance       → AdvanceResponse
 * - GET  /api/training/badges                           → {badges:[...], earned:[...]}
 * - GET  /api/training/export?format=csv|json           → 원시 본문 (다운로드용)
 */
import { jsonRequest, rawRequest } from './client';

// ── 도메인 타입 (서버 m5-types.ts 미러 — Wave 2에서 shared로 프로모션 예정) ──

/** 5단 난이도 (FR-T5) */
export type TrainingDifficulty =
  | 'beginner'
  | 'intermediate'
  | 'advanced'
  | 'expert'
  | 'master';

/** 정답 공개 게이팅 정책 */
export type SolutionRevealPolicy =
  | { type: 'after_solve' }
  | { type: 'after_attempts'; threshold: number }
  | { type: 'time'; at: string }
  | { type: 'manual' };

/** 학습 경로 내 문제 항목 */
export interface TrainingPathChallenge {
  challengeId: string;
  order: number;
  solutionReveal: SolutionRevealPolicy;
}

/** 학습 경로 (FR-T3) */
export interface TrainingPath {
  slug: string;
  name: string;
  description?: string | null;
  difficulty: TrainingDifficulty;
  challenges: TrainingPathChallenge[];
  xpPolicy?: { solveXp: number; revealXp: number };
}

/** 진행률 상태 */
export type TrainingProgressStatus =
  | 'not_started'
  | 'in_progress'
  | 'solved'
  | 'revealed';

/** 진행률 행 */
export interface TrainingProgressRow {
  userId: string;
  pathSlug: string;
  challengeId: string;
  status: TrainingProgressStatus;
  attempts: number;
  xpAwarded: number;
  revealedAt: string | null;
  updatedAt: string;
}

/** 레벨 (XP 파생 — FR-T5) */
export interface TrainingLevel {
  level: number;
  name: 'Beginner' | 'Intermediate' | 'Advanced' | 'Expert' | 'Master';
  fromXp: number;
  nextXp: number | null;
  progressPercent: number;
}

/** 배지 정의 */
export interface Badge {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  icon: string | null;
  category: string;
  criteria: Record<string, unknown>;
  eventId: string | null;
}

/** 사용자 배지 부여 */
export interface UserBadge {
  userId: string;
  badgeId: string;
  earnedAt: string;
}

/** GET /api/training/progress 응답 */
export interface TrainingProgressResponse {
  rows: TrainingProgressRow[];
  xpTotal: number;
  level: TrainingLevel;
  badges: UserBadge[];
}

/** POST advance 응답 */
export interface AdvanceResponse {
  row: TrainingProgressRow;
  xpTotal: number;
  level: TrainingLevel;
  newBadges: UserBadge[];
  badges: UserBadge[];
}

/** GET /api/training/badges 응답 */
export interface TrainingBadgesResponse {
  badges: Badge[];
  earned: UserBadge[];
}

/** Training API — client.ts의 api 객체와 동일 스타일 */
export const trainingApi = {
  /** 서버 응답 {paths:[...]} 언랩 */
  async listPaths(slug: string): Promise<TrainingPath[]> {
    const res = await jsonRequest<{ paths: TrainingPath[] }>(
      'GET',
      `/events/${encodeURIComponent(slug)}/training/paths`,
    );
    return res.paths;
  },
  upsertPath(slug: string, path: TrainingPath): Promise<{ path: TrainingPath; paths: TrainingPath[] }> {
    return jsonRequest<{ path: TrainingPath; paths: TrainingPath[] }>(
      'POST',
      `/events/${encodeURIComponent(slug)}/training/paths`,
      path,
    );
  },
  /** 자기 진행률 + XP + 레벨 + 배지 (인증 필요) */
  getProgress(): Promise<TrainingProgressResponse> {
    return jsonRequest<TrainingProgressResponse>('GET', '/training/progress');
  },
  /** 시도/솔브/정답 공개 기록 (인증 필요) */
  advanceProgress(
    pathSlug: string,
    input: { challengeId: string; outcome: 'attempt' | 'solve' | 'reveal'; eventSlug?: string },
  ): Promise<AdvanceResponse> {
    return jsonRequest<AdvanceResponse>(
      'POST',
      `/training/progress/${encodeURIComponent(pathSlug)}/advance`,
      input,
    );
  },
  /** 배지 카탈로그 (공개) + 인증 시 자기 획득 목록 */
  listBadges(): Promise<TrainingBadgesResponse> {
    return jsonRequest<TrainingBadgesResponse>('GET', '/training/badges');
  },
  /**
   * 진행 내보내기 (FR-T4) — 원시 본문(문자열) 반환.
   * CSV는 텍스트, JSON은 직렬화된 문자열로 반환되므로 호출자가 Blob
   * 다운로드를 직접 구성한다 (rawRequest의 JSON 파싱을 우회).
   */
  exportProgress(format: 'csv' | 'json'): Promise<string> {
    return rawRequest('GET', `/training/export?format=${format}`);
  },
};