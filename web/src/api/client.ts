import type {
  Announcement,
  AuthResponse,
  Challenge,
  CreateChallengeRequest,
  CreateEventRequest,
  CreateTeamRequest,
  Event,
  EventStatus,
  ExportResponse,
  JoinTeamRequest,
  LeaderboardResponse,
  LoginRequest,
  RegisterRequest,
  ScoringEvent,
  Submission,
  SubmitFlagRequest,
  SubmitFlagResponse,
  Team,
  User,
} from '@flagstorm/shared';

// ─────────────────────────────────────────────
// 래핑 목록 응답 DTO — 서버는 목록을 {events:[...]} 형태로 반환한다.
// (shared 승격 권장 — Stream A와 coord 대상; 현재는 웹 로컬 타입)
// ─────────────────────────────────────────────

export interface ListEventsResponse {
  events: Event[];
}

export interface ListChallengesResponse {
  challenges: Array<
    Challenge & { solveCount?: number; myStatus?: 'unsolved' | 'submitted' | 'solved' }
  >;
}

export interface ListTeamsResponse {
  teams: Team[];
}

export interface ListAnnouncementsResponse {
  announcements: Announcement[];
}

/** GET /api/auth/me — 서버는 {user}로 래핑 */
export interface MeResponse {
  user: User;
}

/** POST /api/events/:slug/teams/join — 서버는 {team, member} 반환 */
export interface JoinTeamResponse {
  team: Team;
  member: { userId: string; role: string; joinedAt: string };
}

/** 정규화된 API 오류 — {status, code, message} */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const STATUS_FALLBACK_CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'validation_error',
  429: 'rate_limited',
  500: 'internal_error',
  502: 'bad_gateway',
  503: 'service_unavailable',
};

function fallbackCode(status: number): string {
  return STATUS_FALLBACK_CODES[status] ?? `http_${status}`;
}

/**
 * 오류 본문 정규화. 서버 계약: { error: { code, message } } 또는 { code, message }.
 * JSON이 아니거나 필드가 없으면 HTTP status 기반 기본값 사용.
 */
export function normalizeError(status: number, body: unknown): ApiError {
  if (body && typeof body === 'object') {
    const obj = body as Record<string, unknown>;
    const nested = obj.error;
    const source =
      nested && typeof nested === 'object' ? (nested as Record<string, unknown>) : obj;
    const code = typeof source.code === 'string' ? source.code : fallbackCode(status);
    const message =
      typeof source.message === 'string'
        ? source.message
        : typeof obj.message === 'string'
          ? obj.message
          : fallbackCode(status);
    return new ApiError(status, code, message);
  }
  return new ApiError(status, fallbackCode(status), fallbackCode(status));
}

async function parseBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * 공용 JSON REST 요청 헬퍼 — api/adminApi/phasesApi/rulesApi/hillsApi/
 * rangeApi/adApi/trainingApi 클라이언트가 공유한다.
 * 관례: 상대 `/api` 경로, 쿠키 세션(credentials: include), JSON 본문,
 * !ok 시 normalizeError로 ApiError 정규화.
 */
export async function jsonRequest<T>(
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
  const parsed = await parseBody(res);
  if (!res.ok) {
    throw normalizeError(res.status, parsed);
  }
  return parsed as T;
}

/**
 * 비-JSON 원시 본문(문자열) 요청 헬퍼 — CSV 다운로드 등 텍스트 응답용.
 * 오류는 jsonRequest와 동일하게 정규화한다.
 */
export async function rawRequest(method: string, path: string): Promise<string> {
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

/** 재시도 안전 멱등성 키 생성 (crypto.randomUUID 미지원 환경 폴백 포함) */
export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * 힌트 구매 응답 — 서버 계약: 제출+채점 이벤트+팀 총점
 * (POST .../hints/:hintId/buy → 201 {submission, scoringEvents, teamScoreAfter}).
 */
export interface HintPurchaseResponse {
  submission: Submission;
  scoringEvents: ScoringEvent[];
  teamScoreAfter: number;
}

/**
 * Stream A REST 계약에 맞춘 타입 지정 API 클라이언트.
 * 서버가 목록/단수 응답을 {events:[...]} 형태로 래핑하는 엔드포인트는
 * 클라이언트에서 언랩하여 도메인 타입을 그대로 반환한다.
 */
export const api = {
  // ── 인증 ──
  register(input: RegisterRequest): Promise<AuthResponse> {
    return jsonRequest<AuthResponse>('POST', '/auth/register', input);
  },
  login(input: LoginRequest): Promise<AuthResponse> {
    return jsonRequest<AuthResponse>('POST', '/auth/login', input);
  },
  /** 서버는 204 No Content (빈 본문) */
  async logout(): Promise<void> {
    await jsonRequest<unknown>('POST', '/auth/logout');
  },
  /** 서버 응답 {user} 언랩 */
  async me(): Promise<User> {
    const res = await jsonRequest<MeResponse>('GET', '/auth/me');
    return res.user;
  },

  // ── 이벤트 ──
  /** 서버 응답 {events:[...]} 언랩 */
  async listEvents(): Promise<Event[]> {
    const res = await jsonRequest<ListEventsResponse>('GET', '/events');
    return res.events;
  },
  createEvent(input: CreateEventRequest): Promise<Event> {
    return jsonRequest<Event>('POST', '/events', input);
  },
  getEvent(slug: string): Promise<Event> {
    return jsonRequest<Event>('GET', `/events/${encodeURIComponent(slug)}`);
  },
  updateEvent(slug: string, patch: Partial<CreateEventRequest>): Promise<Event> {
    return jsonRequest<Event>('PATCH', `/events/${encodeURIComponent(slug)}`, patch);
  },
  updateEventStatus(slug: string, status: EventStatus): Promise<Event> {
    return jsonRequest<Event>('PATCH', `/events/${encodeURIComponent(slug)}/status`, { status });
  },
  exportEvent(slug: string): Promise<ExportResponse> {
    return jsonRequest<ExportResponse>('GET', `/events/${encodeURIComponent(slug)}/export`);
  },

  // ── 팀 ──
  /** 서버 응답 {teams:[...]} 언랩 */
  async listTeams(slug: string): Promise<Team[]> {
    const res = await jsonRequest<ListTeamsResponse>(
      'GET',
      `/events/${encodeURIComponent(slug)}/teams`,
    );
    return res.teams;
  },
  createTeam(slug: string, input: CreateTeamRequest): Promise<Team> {
    return jsonRequest<Team>('POST', `/events/${encodeURIComponent(slug)}/teams`, input);
  },
  /** 서버 응답 {team, member} 언랩 — team 반환 */
  async joinTeam(slug: string, input: JoinTeamRequest): Promise<Team> {
    const res = await jsonRequest<JoinTeamResponse>(
      'POST',
      `/events/${encodeURIComponent(slug)}/teams/join`,
      input,
    );
    return res.team;
  },

  // ── 문제 ──
  /** 서버 응답 {challenges:[...]} 언랩 (solveCount/myStatus 파생 필드 포함) */
  async listChallenges(slug: string): Promise<Challenge[]> {
    const res = await jsonRequest<ListChallengesResponse>(
      'GET',
      `/events/${encodeURIComponent(slug)}/challenges`,
    );
    return res.challenges;
  },
  createChallenge(slug: string, input: CreateChallengeRequest): Promise<Challenge> {
    return jsonRequest<Challenge>('POST', `/events/${encodeURIComponent(slug)}/challenges`, input);
  },
  /** 서버는 슬러그 또는 uuid 모두 허용 (:challengeSlug) — id 전달도 동작 */
  updateChallenge(slug: string, id: string, patch: Partial<CreateChallengeRequest>): Promise<Challenge> {
    return jsonRequest<Challenge>(
      'PATCH',
      `/events/${encodeURIComponent(slug)}/challenges/${encodeURIComponent(id)}`,
      patch,
    );
  },
  /** 서버는 204 No Content (빈 본문) */
  async deleteChallenge(slug: string, id: string): Promise<void> {
    await jsonRequest<unknown>(
      'DELETE',
      `/events/${encodeURIComponent(slug)}/challenges/${encodeURIComponent(id)}`,
    );
  },

  // ── 제출 / 힌트 ──
  submitFlag(slug: string, challengeId: string, input: SubmitFlagRequest): Promise<SubmitFlagResponse> {
    return jsonRequest<SubmitFlagResponse>(
      'POST',
      `/events/${encodeURIComponent(slug)}/challenges/${encodeURIComponent(challengeId)}/submit`,
      input,
    );
  },
  buyHint(slug: string, challengeId: string, hintId: string): Promise<HintPurchaseResponse> {
    return jsonRequest<HintPurchaseResponse>(
      'POST',
      `/events/${encodeURIComponent(slug)}/challenges/${encodeURIComponent(challengeId)}/hints/${encodeURIComponent(hintId)}/buy`,
    );
  },

  // ── 공지 ──
  /** 서버 응답 {announcements:[...]} 언랩 */
  async listAnnouncements(slug: string): Promise<Announcement[]> {
    const res = await jsonRequest<ListAnnouncementsResponse>(
      'GET',
      `/events/${encodeURIComponent(slug)}/announcements`,
    );
    return res.announcements;
  },
  createAnnouncement(
    slug: string,
    input: { title: string; body: string; priority: Announcement['priority'] },
  ): Promise<Announcement> {
    return jsonRequest<Announcement>('POST', `/events/${encodeURIComponent(slug)}/announcements`, input);
  },

  // ── 리더보드 ──
  getLeaderboard(slug: string): Promise<LeaderboardResponse> {
    return jsonRequest<LeaderboardResponse>('GET', `/events/${encodeURIComponent(slug)}/leaderboard`);
  },
};