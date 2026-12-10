import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 로그인 페이지 — 검증 + 오류 표시 + 성공 시 리다이렉트 */
export default function LoginPage() {
  const { t } = useI18n();
  const { login } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;

    let valid = true;
    setEmailError(null);
    setPasswordError(null);
    setFormError(null);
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
      await login(email, password);
      navigate('/');
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.code === 'unauthorized')) {
        setFormError(t('auth.errorInvalidCredentials'));
      } else {
        setFormError(
          err instanceof ApiError && err.message ? err.message : t('auth.errorGeneric'),
        );
      }
      setSubmitting(false);
    }
  }

  return (
    <div style={{ maxWidth: 420, margin: '0 auto' }}>
      <h1 className="page-heading">{t('auth.loginTitle')}</h1>
      <form onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label htmlFor="login-email">{t('auth.email')}</label>
          <input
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
            <span id="login-email-error" className="field-error" role="alert">
              {emailError}
            </span>
          )}
        </div>
        <div className="field">
          <label htmlFor="login-password">{t('auth.password')}</label>
          <input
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
            <span id="login-password-error" className="field-error" role="alert">
              {passwordError}
            </span>
          )}
        </div>
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={submitting}>
          {submitting ? t('auth.loggingIn') : t('auth.loginSubmit')}
        </button>
      </form>
      <p style={{ marginTop: '1rem', color: 'var(--text-muted)', fontSize: '0.9rem' }}>
        {t('auth.noAccount')}{' '}
        <Link to="/register">{t('auth.registerSubmit')}</Link>
      </p>
    </div>
  );
}