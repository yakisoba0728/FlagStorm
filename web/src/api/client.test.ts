import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, newIdempotencyKey, normalizeError } from './client';

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as Response;
}

function textResponse(status: number, body: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  } as Response;
}

describe('normalizeError', () => {
  it('중첩 오류 본문 { error: { code, message } }을 정규화', () => {
    const err = normalizeError(422, {
      error: { code: 'validation_error', message: 'points must be positive' },
    });
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(422);
    expect(err.code).toBe('validation_error');
    expect(err.message).toBe('points must be positive');
  });

  it('평면 오류 본문 { code, message }을 정규화', () => {
    const err = normalizeError(409, { code: 'conflict', message: 'slug already exists' });
    expect(err.status).toBe(409);
    expect(err.code).toBe('conflict');
    expect(err.message).toBe('slug already exists');
  });

  it('비JSON 본문이면 status 기반 코드 fallback', () => {
    const err = normalizeError(500, 'Internal Server Error');
    expect(err.status).toBe(500);
    expect(err.code).toBe('internal_error');
  });

  it('본문에 코드 없으면 status fallback 코드 사용', () => {
    const err = normalizeError(404, { message: 'Event not found' });
    expect(err.code).toBe('not_found');
    expect(err.message).toBe('Event not found');
  });

  it('빈 본문이면 status fallback', () => {
    const err = normalizeError(429, null);
    expect(err.code).toBe('rate_limited');
  });
});

describe('api client', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('GET 요청은 credentials include, {events} 래핑 언랩 후 배열 반환', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { events: [{ id: 'e1', slug: 'demo' }] }),
    );
    const events = await api.listEvents();
    expect(events).toEqual([{ id: 'e1', slug: 'demo' }]);
    expect(Array.isArray(events)).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/events',
      expect.objectContaining({ method: 'GET', credentials: 'include' }),
    );
  });

  it('me()는 {user} 래핑을 언랩하여 User 반환', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { user: { id: 'u1', email: 'a@b.c', displayName: 'A', locale: 'ko', role: 'player', createdAt: 'x' } }),
    );
    const user = await api.me();
    expect(user).toMatchObject({ id: 'u1', email: 'a@b.c' });
    expect((user as { user?: unknown }).user).toBeUndefined();
  });

  it('listChallenges()는 {challenges} 래핑을 언랩', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { challenges: [{ id: 'c1', title: 'T', solveCount: 2, myStatus: 'solved' }] }),
    );
    const challenges = await api.listChallenges('demo');
    expect(Array.isArray(challenges)).toBe(true);
    expect(challenges).toEqual([
      expect.objectContaining({ id: 'c1', solveCount: 2, myStatus: 'solved' }),
    ]);
  });

  it('listTeams()는 {teams} 래핑을 언랩', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { teams: [{ id: 't1', slug: 'red' }] }));
    expect(await api.listTeams('demo')).toEqual([{ id: 't1', slug: 'red' }]);
  });

  it('joinTeam()은 {team, member} 응답에서 team을 언랩', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(201, { team: { id: 't1', slug: 'red' }, member: { userId: 'u1', role: 'member', joinedAt: 'x' } }),
    );
    const team = await api.joinTeam('demo', { joinCode: 'ABCD1234' });
    expect(team).toMatchObject({ id: 't1', slug: 'red' });
  });

  it('listAnnouncements()는 {announcements} 래핑을 언랩', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { announcements: [{ id: 'a1', title: '공지' }] }),
    );
    expect(await api.listAnnouncements('demo')).toEqual([{ id: 'a1', title: '공지' }]);
  });

  it('logout()은 204 빈 본문에서도 예외 없이 resolve', async () => {
    fetchMock.mockResolvedValueOnce(textResponse(204, ''));
    await expect(api.logout()).resolves.toBeUndefined();
  });

  it('deleteChallenge()는 204 빈 본문에서도 예외 없이 resolve', async () => {
    fetchMock.mockResolvedValueOnce(textResponse(204, ''));
    await expect(api.deleteChallenge('demo', 'c1')).resolves.toBeUndefined();
  });

  it('POST는 본문을 JSON 직렬화하여 전송', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'e1' }));
    await api.createEvent({ slug: 'demo', name: 'Demo CTF', modes: ['jeopardy'] });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/events',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ slug: 'demo', name: 'Demo CTF', modes: ['jeopardy'] }),
      }),
    );
  });

  it('4xx 응답은 ApiError로 정규화', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(404, { error: { code: 'not_found', message: 'Event not found' } }),
    );
    await expect(api.getEvent('missing')).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      code: 'not_found',
      message: 'Event not found',
    });
  });

  it('비JSON 5xx 응답도 ApiError로 정규화', async () => {
    fetchMock.mockResolvedValueOnce(textResponse(503, 'Service Unavailable'));
    await expect(api.listEvents()).rejects.toMatchObject({
      status: 503,
      code: 'service_unavailable',
    });
  });

  it('플래그 제출은 멱등성 키를 포함해 전송', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        submission: { id: 's1', result: 'correct' },
        scoringEvents: [],
        teamScoreAfter: 200,
      }),
    );
    await api.submitFlag('demo', 'c1', { idempotencyKey: 'key-1', payload: 'FLAG{x}' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/events/demo/challenges/c1/submit',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ idempotencyKey: 'key-1', payload: 'FLAG{x}' }),
      }),
    );
  });
});

describe('newIdempotencyKey', () => {
  it('고유한 문자열 키를 생성한다', () => {
    const keys = new Set(Array.from({ length: 50 }, () => newIdempotencyKey()));
    expect(keys.size).toBe(50);
    for (const key of keys) expect(typeof key).toBe('string');
  });
});