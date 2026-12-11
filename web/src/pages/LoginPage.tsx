import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Loader2, LogIn } from 'lucide-react';
import { ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader } from '../components/ui/card';
import { Input, Label } from '../components/ui/field';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 로그인 페이지 — 인라인 필드 검증 + 제출 중 로딩 + 성공/실패 토스트.
 * 성공 시 홈으로 리다이렉트 (기존 라우트/동작 유지).
 */
export default function LoginPage() {
  const { t } = useI18n();
  const { login } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;

    let valid = true;
    setEmailError(null);
    setPasswordError(null);
    if (!EMAIL_PATTERN.test(email)) {
      setEmailError(t('auth.errorEmailInvalid'));
      valid = false;
    }
    if (password.length < 8) {
      setPasswordError(t('auth.errorPasswordShort'));
      valid = false;
    }
    if (!valid) return;

    setSubmitting(true);
    try {
      const user = await login(email, password);
      toast.success(t('auth.welcome', { name: user.displayName }));
      navigate('/');
    } catch (err) {
      const message =
        err instanceof ApiError && (err.status === 401 || err.code === 'unauthorized')
          ? t('auth.errorInvalidCredentials')
          : err instanceof ApiError && err.message
            ? err.message
            : t('auth.errorGeneric');
      toast.error(message);
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-md py-6">
      <Card>
        <CardHeader className="items-center gap-3 pb-2 text-center">
          <span
            className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/15 text-primary"
            aria-hidden
          >
            <LogIn className="h-6 w-6" />
          </span>
          <h1 className="text-xl font-semibold tracking-tight text-fg">
            {t('auth.loginTitle')}
          </h1>
          <p className="text-sm text-muted">{t('common.tagline')}</p>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="login-email">{t('auth.email')}</Label>
              <Input
                id="login-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
                required
                aria-invalid={emailError != null}
                aria-describedby={emailError ? 'login-email-error' : undefined}
              />
              {emailError && (
                <span id="login-email-error" className="text-xs text-danger" role="alert">
                  {emailError}
                </span>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="login-password">{t('auth.password')}</Label>
              <Input
                id="login-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
                aria-invalid={passwordError != null}
                aria-describedby={passwordError ? 'login-password-error' : undefined}
              />
              {passwordError && (
                <span id="login-password-error" className="text-xs text-danger" role="alert">
                  {passwordError}
                </span>
              )}
            </div>
            <Button type="submit" className="mt-1 w-full" disabled={submitting}>
              {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              {submitting ? t('auth.loggingIn') : t('auth.loginSubmit')}
            </Button>
          </form>
          <p className="mt-5 text-center text-sm text-muted">
            {t('auth.noAccount')}{' '}
            <Link
              to="/register"
              className="rounded font-medium text-primary transition-colors hover:text-primary-hover hover:underline focus-visible:ring-2 focus-visible:ring-primary/60"
            >
              {t('auth.registerSubmit')}
            </Link>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}