import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthContext';
import { I18nProvider, useI18n } from './i18n';
import { Layout } from './components/Layout';
import { Button } from './components/ui/button';
import HomePage from './pages/HomePage';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import EventBoardPage from './pages/EventBoardPage';
import LeaderboardPage from './pages/LeaderboardPage';
import WatchPage from './pages/WatchPage';
import AdminPage from './pages/AdminPage';
import AttackDefensePage from './pages/AttackDefensePage';
import KingOfTheHillPage from './pages/KingOfTheHillPage';
import RangePage from './pages/RangePage';
import TrainingPage from './pages/TrainingPage';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 15_000,
      refetchOnWindowFocus: false,
    },
  },
});

function NotFoundPage() {
  const { t } = useI18n();
  return (
    <div className="flex flex-col items-center justify-center gap-4 py-24 text-center">
      <h1 className="text-3xl font-semibold tracking-tight text-fg">
        {t('layout.notFound')}
      </h1>
      <p className="max-w-md text-sm text-muted">{t('layout.notFoundMessage')}</p>
      <Link to="/" className="focus-visible:ring-2 focus-visible:ring-primary/60 rounded-lg">
        <Button>{t('nav.home')}</Button>
      </Link>
    </div>
  );
}

/** 라우트 테이블 (테스트에서 MemoryRouter와 함께 사용 가능) */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Layout />}>
        <Route index element={<HomePage />} />
        <Route path="login" element={<LoginPage />} />
        <Route path="register" element={<RegisterPage />} />
        <Route path="events/:slug" element={<EventBoardPage />} />
        <Route path="events/:slug/leaderboard" element={<LeaderboardPage />} />
        <Route path="events/:slug/watch" element={<WatchPage />} />
        <Route path="events/:slug/attack-defense" element={<AttackDefensePage />} />
        <Route path="events/:slug/king-of-the-hill" element={<KingOfTheHillPage />} />
        <Route path="events/:slug/range" element={<RangePage />} />
        <Route path="events/:slug/training" element={<TrainingPage />} />
        <Route
          path="admin/events/:slug"
          element={
            <AdminGate>
              <AdminPage />
            </AdminGate>
          }
        />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}

/** AuthContext의 user.locale을 I18nProvider에 중계 */
function I18nBridge({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  return <I18nProvider userLocale={user?.locale}>{children}</I18nProvider>;
}

/**
 * 관리자 라우트 role 게이트 (M6, FR-U2) — 서버 requireRole이 최종 권한을
 * 강제하므로 UI는/player를 조기 차단해 403 왕복 없이 안내한다.
 * author/organizer/admin 통과 (서버 writer 게이트와 동일 수준).
 */
function AdminGate({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const { t } = useI18n();
  if (!user) {
    return (
      <div>
        <h1 className="page-heading">{t('admin.heading')}</h1>
        <p className="page-subheading">{t('layout.notAuthenticated')}</p>
        <Link to="/login" className="btn btn-primary">
          {t('nav.login')}
        </Link>
      </div>
    );
  }
  if (user.role === 'player') {
    return (
      <div>
        <h1 className="page-heading">{t('admin.heading')}</h1>
        <p className="page-subheading">{t('admin.accessDenied')}</p>
        <Link to="/" className="btn btn-primary">
          {t('nav.home')}
        </Link>
      </div>
    );
  }
  return <>{children}</>;
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <I18nBridge>
          <BrowserRouter>
            <AppRoutes />
          </BrowserRouter>
        </I18nBridge>
      </AuthProvider>
    </QueryClientProvider>
  );
}