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

  it('GET 요청은 credentials include와 JSON 파싱 결과 반환', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, [{ id: 'e1', slug: 'demo' }]));
    const events = await api.listEvents();
    expect(events).toEqual([{ id: 'e1', slug: 'demo' }]);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/events',
      expect.objectContaining({ method: 'GET', credentials: 'include' }),
    );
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