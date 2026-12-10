import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, beforeEach } from 'vitest';
import {
  I18nProvider,
  createTranslator,
  resolveInitialLocale,
  useI18n,
} from './index';
import { ko } from './ko';
import { en } from './en';

describe('createTranslator', () => {
  it('중첩 키를 조회한다', () => {
    const t = createTranslator(ko);
    expect(t('home.heading')).toBe('대회');
    expect(t('leaderboard.myTeam')).toBe('내 팀');
  });

  it('{param} 보간을 수행한다', () => {
    const t = createTranslator(ko);
    expect(t('home.teamsCount', { count: 12 })).toBe('12개 팀');
    expect(
      t('challenge.submitSuccess', { points: 150 }),
    ).toBe('정답입니다! +150점');
  });

  it('params가 없으면 원문을 그대로 반환한다', () => {
    const t = createTranslator(en);
    expect(t('nav.logout')).toBe('Log out');
  });

  it('존재하지 않는 키는 키 자체를 반환한다 (폴백)', () => {
    const t = createTranslator(ko);
    expect(t('does.not.exist')).toBe('does.not.exist');
  });

  it('보간 파라미터가 없으면 플레이스홀더를 유지한다', () => {
    const t = createTranslator(ko);
    expect(t('home.teamsCount')).toBe('{count}개 팀');
  });
});

describe('resolveInitialLocale', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('사용자 로케일이 최우선', () => {
    localStorage.setItem('flagstorm.locale', 'en');
    expect(resolveInitialLocale('ko', localStorage, 'en-US')).toBe('ko');
  });

  it('사용자 로케일이 없으면 localStorage', () => {
    localStorage.setItem('flagstorm.locale', 'en');
    expect(resolveInitialLocale(undefined, localStorage, 'ko-KR')).toBe('en');
  });

  it('저장소가 비어 있으면 브라우저 언어', () => {
    expect(resolveInitialLocale(undefined, localStorage, 'ko-KR')).toBe('ko');
    expect(resolveInitialLocale(undefined, localStorage, 'en-US')).toBe('en');
  });

  it('알 수 없는 저장값은 무시한다', () => {
    localStorage.setItem('flagstorm.locale', 'fr');
    expect(resolveInitialLocale(undefined, localStorage, 'en')).toBe('en');
  });
});

describe('useI18n locale switching', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('setLocale로 로케일이 전환되고 t()가 새 언어를 반환한다', () => {
    const { result } = renderHook(() => useI18n(), {
      wrapper: ({ children }) => <I18nProvider userLocale="ko">{children}</I18nProvider>,
    });

    expect(result.current.locale).toBe('ko');
    expect(result.current.t('home.heading')).toBe('대회');

    act(() => {
      result.current.setLocale('en');
    });

    expect(result.current.locale).toBe('en');
    expect(result.current.t('home.heading')).toBe('Events');
    expect(localStorage.getItem('flagstorm.locale')).toBe('en');
  });

  it('userLocale이 제공되면 그것을 기본 로케일로 사용한다', () => {
    const { result } = renderHook(() => useI18n(), {
      wrapper: ({ children }) => <I18nProvider userLocale="en">{children}</I18nProvider>,
    });
    expect(result.current.locale).toBe('en');
    expect(result.current.t('board.heading')).toBe('Challenges');
  });
});

describe('리소스 일관성', () => {
  it('ko와 en이 동일한 키 구조를 가진다', () => {
    const flatten = (obj: object, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([key, value]) =>
        typeof value === 'object' && value !== null
          ? flatten(value, `${prefix}${key}.`)
          : [`${prefix}${key}`],
      );
    expect(flatten(en).sort()).toEqual(flatten(ko).sort());
  });
});