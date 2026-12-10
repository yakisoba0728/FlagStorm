import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { LOCALES, useI18n, type Locale } from '../i18n';

const THEME_STORAGE_KEY = 'flagstorm.theme';

type Theme = 'dark' | 'light';

function readStoredTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return stored === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/** 앱 셸: 헤더(로고/내비/로케일/인증 상태) + 본문 + 푸터 (UX-1, UX-6, NFR-4/5) */
export function Layout({ children }: { children?: ReactNode }) {
  const { user, logout } = useAuth();
  const { t, locale, setLocale } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const mainRef = useRef<HTMLElement>(null);
  const [theme, setTheme] = useState<Theme>(readStoredTheme);

  // SPA 라우트 변경 시 본문으로 포커스 이동 (WCAG 2.4.3) — 포커스 컨텍스트가
  // 새 페이지로 따라가야 키보드/스크린리더 사용자가 위치를 잃지 않는다.
  useEffect(() => {
    mainRef.current?.focus();
  }, [location.pathname]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // 저장소 불가 환경은 무시
    }
  }, [theme]);

  const handleLogout = useCallback(async () => {
    await logout();
    navigate('/');
  }, [logout, navigate]);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        {t('layout.skipToContent')}
      </a>
      <header className="app-header">
        <Link to="/" className="app-logo">
          <span className="logo-mark" aria-hidden="true">
            ⚡
          </span>
          FlagStorm
          <span className="logo-sub">CTF</span>
        </Link>
        <nav className="app-nav" aria-label={t('nav.menu')}>
          <NavLink to="/">{t('nav.home')}</NavLink>
          {user ? (
            <span className="auth-state">
              <span>{user.displayName}</span>
              <button type="button" className="btn btn-small" onClick={handleLogout}>
                {t('nav.logout')}
              </button>
            </span>
          ) : (
            <>
              <NavLink to="/login">{t('nav.login')}</NavLink>
              <NavLink to="/register">{t('nav.register')}</NavLink>
            </>
          )}
        </nav>
        <div className="header-actions">
          <div className="locale-switcher" role="group" aria-label={t('nav.locale')}>
            {LOCALES.map((l: Locale) => (
              <button
                key={l}
                type="button"
                aria-pressed={locale === l}
                onClick={() => setLocale(l)}
              >
                {l.toUpperCase()}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="theme-toggle"
            aria-pressed={theme === 'light'}
            onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
          >
            {/* 장식 문자는 장식으로만 — 스크린리더에는 라벨만 읽힌다 (NFR-4) */}
            <span aria-hidden="true">{theme === 'dark' ? '☾' : '☀'}</span>{' '}
            {t('nav.theme')}
          </button>
        </div>
      </header>
      <main id="main-content" className="app-main" ref={mainRef} tabIndex={-1}>
        {children ?? <Outlet />}
      </main>
      <footer className="app-footer">{t('layout.footer')}</footer>
    </div>
  );
}