import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { ko, type Ko } from './ko';
import { en } from './en';

export type Locale = 'ko' | 'en';

export const LOCALES: Locale[] = ['ko', 'en'];

export const LOCALE_STORAGE_KEY = 'flagstorm.locale';

type Resources = Ko;

const RESOURCES: Record<Locale, Resources> = { ko, en };

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

/** 점 표기 키(예: "home.heading")로 중첩 리소스를 조회하고 {param} 보간 */
export function createTranslator(resources: Resources): TranslateFn {
  return (key, params) => {
    const value = key
      .split('.')
      .reduce<unknown>(
        (acc, part) =>
          acc !== null && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined,
        resources,
      );
    if (typeof value !== 'string') return key;
    if (!params) return value;
    return value.replace(/\{(\w+)\}/g, (match, name: string) =>
      name in params ? String(params[name]) : match,
    );
  };
}

/**
 * 로케일 결정 (우선순위): 세션 오버라이드(스위치) > 사용자 계정 로케일 >
 * localStorage > 브라우저 언어 > 'ko'
 */
export function resolveInitialLocale(
  userLocale: Locale | undefined,
  storage: Pick<Storage, 'getItem'> | null = safeStorage(),
  browserLanguage = typeof navigator !== 'undefined' ? navigator.language : '',
): Locale {
  if (userLocale && LOCALES.includes(userLocale)) return userLocale;
  const stored = storage?.getItem(LOCALE_STORAGE_KEY);
  if (stored && LOCALES.includes(stored as Locale)) return stored as Locale;
  return browserLanguage?.toLowerCase().startsWith('ko') ? 'ko' : 'en';
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: TranslateFn;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({
  children,
  userLocale,
}: {
  children: ReactNode;
  /** AuthContext의 user.locale — 로드 전이면 undefined */
  userLocale?: Locale;
}) {
  const [override, setOverride] = useState<Locale | null>(null);
  const locale: Locale =
    (override && LOCALES.includes(override) ? override : null) ??
    resolveInitialLocale(userLocale);

  // WCAG 3.1.1 (페이지 언어): 로케일 전환 시 <html lang>을 동기화한다 —
  // index.html의 정적 lang="ko"가 영어 UI에서 스크린리더 발음을 왜곡한다.
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    const storage = safeStorage();
    storage?.setItem(LOCALE_STORAGE_KEY, next);
    setOverride(next);
  }, []);

  const t = useMemo(() => createTranslator(RESOURCES[locale]), [locale]);

  const value = useMemo<I18nContextValue>(() => ({ locale, setLocale, t }), [locale, setLocale, t]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useI18n must be used within I18nProvider');
  return ctx;
}