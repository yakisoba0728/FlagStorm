import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { RegisterRequest, User } from '@flagstorm/shared';
import { api, ApiError } from '../api/client';

/** 세션 토큰 저장 키 — WS 인증(?token=)과 리로드 후 세션 복원에 사용 */
export const TOKEN_STORAGE_KEY = 'flagstorm.token';

function readStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // 저장소 불가 환경 — 메모리 state만 유지
  }
}

export interface AuthContextValue {
  user: User | null;
  /**
   * 세션 토큰 (AuthResponse.token / localStorage 복원).
   * WebSocket 인증(?token=)에 사용 — 쿠키는 httpOnly라 JS에서 읽을 수 없다.
   */
  token: string | null;
  /** 최초 세션 확인 중 */
  loading: boolean;
  login: (email: string, password: string) => Promise<User>;
  register: (input: RegisterRequest) => Promise<User>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(readStoredToken);
  const [loading, setLoading] = useState(true);

  // 마운트 시 세션 복원 (쿠키 기반 — 401이면 비로그인)
  useEffect(() => {
    let cancelled = false;
    api
      .me()
      .then((u) => {
        if (!cancelled) setUser(u);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setUser(null);
        // 세션 만료(401)면 저장된 토큰도 정리 — WS는 익명 읽기 전용 연결로
        // degrade된다 (잘못된 토큰이면 서버가 401). 네트워크 등 일시 오류는
        // 토큰 유지 (재로그인 없이 재시도 가능).
        if (err instanceof ApiError && err.status === 401) {
          setToken(null);
          writeStoredToken(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const res = await api.login({ email, password });
    setUser(res.user);
    setToken(res.token);
    writeStoredToken(res.token);
    return res.user;
  }, []);

  const register = useCallback(async (input: RegisterRequest) => {
    const res = await api.register(input);
    setUser(res.user);
    setToken(res.token);
    writeStoredToken(res.token);
    return res.user;
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      setUser(null);
      setToken(null);
      writeStoredToken(null);
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ user, token, loading, login, register, logout }),
    [user, token, loading, login, register, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}