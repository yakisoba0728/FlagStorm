import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Loader2, UserPlus } from 'lucide-react';
import { ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader } from '../components/ui/card';
import { Input, Label } from '../components/ui/field';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 회원가입 페이지 — 이메일/비밀번호/표시 이름/로케일 인라인 검증 후 가입.
 * 제출 중 로딩 + 성공/실패 토스트, 성공 시 홈으로 리다이렉트.
 */
export default function RegisterPage() {
  const { t, locale: currentLocale } = useI18n();
  const { register } = useAuth();
  const navigate = useNavigate();

  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // 계정 로케일 기본값 = 현재 UI 로케일 (NFR-5 — 대회별 기본 로케일 반영)
  const [locale, setLocale] = useState<'ko' | 'en'>(currentLocale);
  const [nameError, setNameError] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;

    let valid = true;
    setNameError(null);
    setEmailError(null);
    setPasswordError(null);
    if (!displayName.trim()) {
      setNameError(t('auth.errorDisplayNameRequired'));
      valid = false;
    }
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
      const user = await register({
        email,
        password,
        displayName: displayName.trim(),
        locale,
      });
      toast.success(t('auth.welcome', { name: user.displayName }));
      navigate('/');
    } catch (err) {
      const message =
        err instanceof ApiError &&
        (err.status === 409 || err.code === 'conflict' || err.code === 'email_taken')
          ? t('auth.errorEmailTaken')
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
            <UserPlus className="h-6 w-6" />
          </span>
          <h1 className="text-xl font-semibold tracking-tight text-fg">
            {t('auth.registerTitle')}
          </h1>
          <p className="text-sm text-muted">{t('common.tagline')}</p>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="register-name">{t('auth.displayName')}</Label>
              <Input
                id="register-name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                autoComplete="name"
                required
                aria-invalid={nameError != null}
                aria-describedby={nameError ? 'register-name-error' : undefined}
              />
              {nameError && (
                <span id="register-name-error" className="text-xs text-danger" role="alert">
                  {nameError}
                </span>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="register-email">{t('auth.email')}</Label>
              <Input
                id="register-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
                required
                aria-invalid={emailError != null}
                aria-describedby={emailError ? 'register-email-error' : undefined}
              />
              {emailError && (
                <span id="register-email-error" className="text-xs text-danger" role="alert">
                  {emailError}
                </span>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="register-password">{t('auth.password')}</Label>
              <Input
                id="register-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
                required
                aria-invalid={passwordError != null}
                aria-describedby={passwordError ? 'register-password-error' : undefined}
              />
              {passwordError && (
                <span id="register-password-error" className="text-xs text-danger" role="alert">
                  {passwordError}
                </span>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="register-locale">{t('auth.localeLabel')}</Label>
              <select
                id="register-locale"
                value={locale}
                onChange={(e) => setLocale(e.target.value as 'ko' | 'en')}
                className="h-10 w-full rounded-lg border border-line bg-surface px-3 text-sm text-fg transition-colors focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <option value="ko">{t('home.localeKo')}</option>
                <option value="en">{t('home.localeEn')}</option>
              </select>
            </div>
            <Button type="submit" className="mt-1 w-full" disabled={submitting}>
              {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              {submitting ? t('auth.registering') : t('auth.registerSubmit')}
            </Button>
          </form>
          <p className="mt-5 text-center text-sm text-muted">
            {t('auth.hasAccount')}{' '}
            <Link
              to="/login"
              className="rounded font-medium text-primary transition-colors hover:text-primary-hover hover:underline focus-visible:ring-2 focus-visible:ring-primary/60"
            >
              {t('auth.loginSubmit')}
            </Link>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}