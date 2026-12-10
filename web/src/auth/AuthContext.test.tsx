import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth, TOKEN_STORAGE_KEY } from './AuthContext';

const USER = {
  id: 'u1',
  email: 'player@test.flagstorm',
  displayName: 'Player One',
  locale: 'ko' as const,
  role: 'player' as const,
  createdAt: '2026-12-01T00:00:00Z',
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function textResponse(status: number, body: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  } as Response;
}

describe('AuthProvider', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('마운트 시 /me {user} 래핑을 언랩하여 user 설정', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { user: USER }));
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.user).toMatchObject({ id: 'u1', displayName: 'Player One' });
    // 언랩 실패 시 {user:{...}} 형태가 user에 저장되는 회귀 방지
    expect((result.current.user as { user?: unknown }).user).toBeUndefined();
  });

  it('/me 401이면 비로그인 + 저장된 토큰 정리 (WS 익명 degrade 경로)', async () => {
    localStorage.setItem(TOKEN_STORAGE_KEY, 'stale-session-token');
    fetchMock.mockResolvedValueOnce(
      jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } }),
    );
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.user).toBeNull();
    expect(result.current.token).toBeNull();
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('/me 네트워크 오류(401 아님)이면 user만 비우고 토큰은 유지', async () => {
    localStorage.setItem(TOKEN_STORAGE_KEY, 'still-valid-token');
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.user).toBeNull();
    expect(result.current.token).toBe('still-valid-token');
  });

  it('login 성공 시 user+token 설정 및 localStorage 저장', async () => {
    fetchMock
      // 1차: 마운트 시 /me (비로그인)
      .mockResolvedValueOnce(
        jsonResponse(401, { error: { code: 'unauthorized', message: 'Unauthorized' } }),
      )
      // 2차: login → AuthResponse {user, token}
      .mockResolvedValueOnce(
        jsonResponse(200, { user: USER, token: 'session-token-abc' }),
      );
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.login('player@test.flagstorm', 'Password123!');
    });

    expect(result.current.user).toMatchObject({ id: 'u1' });
    expect(result.current.token).toBe('session-token-abc');
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBe('session-token-abc');
  });

  it('logout 시 user/token 클리어 (서버 204 빈 본문)', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { user: USER }))
      .mockResolvedValueOnce(textResponse(204, ''));
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.loading).toBe(false));
    localStorage.setItem(TOKEN_STORAGE_KEY, 'session-token-abc');

    await act(async () => {
      await result.current.logout();
    });

    expect(result.current.user).toBeNull();
    expect(result.current.token).toBeNull();
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
  });
});