import { useEffect, useState } from 'react';
import { Link, Outlet, useNavigate } from 'react-router-dom';
import { LogOut, Moon, ShieldCheck, Sun, Zap } from 'lucide-react';
import { Toaster } from 'sonner';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';

const THEME_STORAGE_KEY = 'flagstorm.theme';
type Theme = 'dark' | 'light';

function readStoredTheme(): Theme {
  const stored = localStorage.getItem(THEME_STORAGE_KEY);
  return stored === 'light' ? 'light' : 'dark';
}

/**
 * 앱 셸 — 고정 헤더(로고·네비·테마/언어 전환·인증 메뉴) + 본문 Outlet + 푸터.
 * 테마는 data-theme 속성으로 전환하고 localStorage에 보존한다.
 * 토스트(sonner)는 테마를 추종한다.
 */
export function Layout() {
  const { t, locale, setLocale } = useI18n();
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [theme, setTheme] = useState<Theme>(readStoredTheme);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  }, [theme]);

  const handleLogout = async () => {
    await logout();
    navigate('/');
  };

  return (
    <div className="flex min-h-screen flex-col bg-bg">
      <header className="sticky top-0 z-40 border-b border-line bg-bg/80 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-4 px-4">
          <Link
            to="/"
            className="flex items-center gap-2 rounded-lg px-1 py-1 focus-visible:ring-2 focus-visible:ring-primary/60"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-fg">
              <Zap className="h-4 w-4" aria-hidden />
            </span>
            <span className="text-base font-semibold tracking-tight text-fg">
              FlagStorm
            </span>
            <Badge variant="accent" className="hidden sm:inline-flex">
              CTF
            </Badge>
          </Link>

          <nav className="ml-2 hidden items-center gap-1 md:flex" aria-label={t('nav.home')}>
            <Link
              to="/"
              className="rounded-md px-3 py-1.5 text-sm font-medium text-muted transition-colors hover:bg-surface-2 hover:text-fg focus-visible:ring-2 focus-visible:ring-primary/60"
            >
              {t('nav.home')}
            </Link>
          </nav>

          <div className="ml-auto flex items-center gap-2">
            {/* 언어 전환 — KO/EN 세그먼트 */}
            <div
              className="flex items-center rounded-lg bg-surface-2 p-0.5"
              role="group"
              aria-label={t('nav.locale')}
            >
              {(['ko', 'en'] as const).map((l) => (
                <button
                  key={l}
                  type="button"
                  onClick={() => setLocale(l)}
                  aria-pressed={locale === l}
                  className={`rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-primary/60 ${
                    locale === l
                      ? 'bg-primary text-primary-fg'
                      : 'text-muted hover:text-fg'
                  }`}
                >
                  {l.toUpperCase()}
                </button>
              ))}
            </div>

            {/* 테마 전환 */}
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              aria-label={t('nav.theme')}
            >
              {theme === 'dark' ? (
                <Sun className="h-4 w-4" aria-hidden />
              ) : (
                <Moon className="h-4 w-4" aria-hidden />
              )}
            </Button>

            {user ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="sm" className="gap-2">
                    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary/20 text-xs font-semibold text-primary">
                      {user.displayName.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="hidden max-w-28 truncate sm:inline">
                      {user.displayName}
                    </span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuLabel className="flex items-center gap-2">
                    {user.displayName}
                    <Badge variant={user.role === 'admin' || user.role === 'organizer' ? 'accent' : 'muted'}>
                      {user.role}
                    </Badge>
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => navigate('/')}>
                    {t('nav.home')}
                  </DropdownMenuItem>
                  {(user.role === 'admin' || user.role === 'organizer') && (
                    <DropdownMenuItem onSelect={() => navigate('/admin')}>
                      <ShieldCheck className="h-4 w-4" aria-hidden />
                      {t('nav.admin')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => void handleLogout()}>
                    <LogOut className="h-4 w-4" aria-hidden />
                    {t('nav.logout')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <>
                <Button variant="ghost" size="sm" onClick={() => navigate('/login')}>
                  {t('nav.login')}
                </Button>
                <Button size="sm" onClick={() => navigate('/register')}>
                  {t('nav.register')}
                </Button>
              </>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8">
        <Outlet />
      </main>

      <footer className="border-t border-line bg-surface/40">
        <div className="mx-auto flex max-w-6xl flex-col items-center gap-1 px-4 py-6 text-center">
          <p className="text-sm font-medium text-fg">
            {t('common.appName')}
            <span className="text-muted"> — {t('common.tagline')}</span>
          </p>
          <p className="text-xs text-muted">Apache-2.0</p>
        </div>
      </footer>

      <Toaster theme={theme} richColors position="top-right" />
    </div>
  );
}