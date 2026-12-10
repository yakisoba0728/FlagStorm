import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 회원가입 페이지 — 이메일/비밀번호/표시 이름/로케일 검증 후 가입 */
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
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;

    let valid = true;
    setNameError(null);
    setEmailError(null);
    setPasswordError(null);
    setFormError(null);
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
      await register({
        email,
        password,
        displayName: displayName.trim(),
        locale,
      });
      navigate('/');
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'conflict' || err.code === 'email_taken')) {
        setFormError(t('auth.errorEmailTaken'));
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
      <h1 className="page-heading">{t('auth.registerTitle')}</h1>
      <form onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label htmlFor="register-name">{t('auth.displayName')}</label>
          <input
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
            <span id="register-name-error" className="field-error" role="alert">
              {nameError}
            </span>
          )}
        </div>
        <div className="field">
          <label htmlFor="register-email">{t('auth.email')}</label>
          <input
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
            <span id="register-email-error" className="field-error" role="alert">
              {emailError}
            </span>
          )}
        </div>
        <div className="field">
          <label htmlFor="register-password">{t('auth.password')}</label>
          <input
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
            <span id="register-password-error" className="field-error" role="alert">
              {passwordError}
            </span>
          )}
        </div>
        <div className="field">
          <label htmlFor="register-locale">{t('auth.localeLabel')}</label>
          <select
            id="register-locale"
            value={locale}
            onChange={(e) => setLocale(e.target.value as 'ko' | 'en')}
          >
            <option value="ko">{t('home.localeKo')}</option>
            <option value="en">{t('home.localeEn')}</option>
          </select>
        </div>
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={submitting}>
          {submitting ? t('auth.registering') : t('auth.registerSubmit')}
        </button>
      </form>
      <p style={{ marginTop: '1rem', color: 'var(--text-muted)', fontSize: '0.9rem' }}>
        {t('auth.hasAccount')} <Link to="/login">{t('auth.loginSubmit')}</Link>
      </p>
    </div>
  );
}