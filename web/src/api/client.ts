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
  SubmitFlagRequest,
  SubmitFlagResponse,
  Team,
  User,
} from '@flagstorm/shared';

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

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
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

/** 재시도 안전 멱등성 키 생성 (crypto.randomUUID 미지원 환경 폴백 포함) */
export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export interface HintPurchaseResponse {
  hint: { id: string; text: string; cost: number };
  /** 힌트 구매 후 팀 총점 (서버가 내려주지 않으면 undefined) */
  teamScoreAfter?: number;
}

/** Stream A REST 계약에 맞춘 타입 지정 API 클라이언트 */
export const api = {
  // ── 인증 ──
  register(input: RegisterRequest): Promise<AuthResponse> {
    return request<AuthResponse>('POST', '/auth/register', input);
  },
  login(input: LoginRequest): Promise<AuthResponse> {
    return request<AuthResponse>('POST', '/auth/login', input);
  },
  logout(): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>('POST', '/auth/logout');
  },
  me(): Promise<User> {
    return request<User>('GET', '/auth/me');
  },

  // ── 이벤트 ──
  listEvents(): Promise<Event[]> {
    return request<Event[]>('GET', '/events');
  },
  createEvent(input: CreateEventRequest): Promise<Event> {
    return request<Event>('POST', '/events', input);
  },
  getEvent(slug: string): Promise<Event> {
    return request<Event>('GET', `/events/${encodeURIComponent(slug)}`);
  },
  updateEvent(slug: string, patch: Partial<CreateEventRequest>): Promise<Event> {
    return request<Event>('PATCH', `/events/${encodeURIComponent(slug)}`, patch);
  },
  updateEventStatus(slug: string, status: EventStatus): Promise<Event> {
    return request<Event>('PATCH', `/events/${encodeURIComponent(slug)}/status`, { status });
  },
  exportEvent(slug: string): Promise<ExportResponse> {
    return request<ExportResponse>('GET', `/events/${encodeURIComponent(slug)}/export`);
  },

  // ── 팀 ──
  listTeams(slug: string): Promise<Team[]> {
    return request<Team[]>('GET', `/events/${encodeURIComponent(slug)}/teams`);
  },
  createTeam(slug: string, input: CreateTeamRequest): Promise<Team> {
    return request<Team>('POST', `/events/${encodeURIComponent(slug)}/teams`, input);
  },
  joinTeam(slug: string, input: JoinTeamRequest): Promise<Team> {
    return request<Team>('POST', `/events/${encodeURIComponent(slug)}/teams/join`, input);
  },

  // ── 문제 ──
  listChallenges(slug: string): Promise<Challenge[]> {
    return request<Challenge[]>('GET', `/events/${encodeURIComponent(slug)}/challenges`);
  },
  createChallenge(slug: string, input: CreateChallengeRequest): Promise<Challenge> {
    return request<Challenge>('POST', `/events/${encodeURIComponent(slug)}/challenges`, input);
  },
  updateChallenge(slug: string, id: string, patch: Partial<CreateChallengeRequest>): Promise<Challenge> {
    return request<Challenge>(
      'PATCH',
      `/events/${encodeURIComponent(slug)}/challenges/${encodeURIComponent(id)}`,
      patch,
    );
  },
  deleteChallenge(slug: string, id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      'DELETE',
      `/events/${encodeURIComponent(slug)}/challenges/${encodeURIComponent(id)}`,
    );
  },

  // ── 제출 / 힌트 ──
  submitFlag(slug: string, challengeId: string, input: SubmitFlagRequest): Promise<SubmitFlagResponse> {
    return request<SubmitFlagResponse>(
      'POST',
      `/events/${encodeURIComponent(slug)}/challenges/${encodeURIComponent(challengeId)}/submit`,
      input,
    );
  },
  buyHint(slug: string, challengeId: string, hintId: string): Promise<HintPurchaseResponse> {
    return request<HintPurchaseResponse>(
      'POST',
      `/events/${encodeURIComponent(slug)}/challenges/${encodeURIComponent(challengeId)}/hints/${encodeURIComponent(hintId)}/buy`,
    );
  },

  // ── 공지 ──
  listAnnouncements(slug: string): Promise<Announcement[]> {
    return request<Announcement[]>('GET', `/events/${encodeURIComponent(slug)}/announcements`);
  },
  createAnnouncement(
    slug: string,
    input: { title: string; body: string; priority: Announcement['priority'] },
  ): Promise<Announcement> {
    return request<Announcement>('POST', `/events/${encodeURIComponent(slug)}/announcements`, input);
  },

  // ── 리더보드 ──
  getLeaderboard(slug: string): Promise<LeaderboardResponse> {
    return request<LeaderboardResponse>('GET', `/events/${encodeURIComponent(slug)}/leaderboard`);
  },
};