import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Challenge } from '@flagstorm/shared';
import { I18nProvider } from '../i18n';
import { ChallengeForm } from './ChallengeForm';

/**
 * 문제 생성/수정 폼 테스트.
 * 회귀 방지 (M1 갭): 상태(status) 필드가 존재하고, 기본값이 'published'여야
 * UI 생성 문제가 참가자 보드에 노출된다 (서버 기본값은 'draft').
 */

function makeChallenge(overrides: Partial<Challenge> = {}): Challenge {
  return {
    id: 'c1',
    eventId: 'e1',
    slug: 'welcome',
    title: 'Welcome',
    description: 'Warmup challenge',
    category: 'misc',
    points: 100,
    status: 'published',
    sortOrder: 0,
    config: { flag: { type: 'static', value: 'FLAG{x}' }, hints: [] },
    createdBy: 'u1',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function renderForm(initial?: Challenge | null) {
  const fetchMock = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse(201, makeChallenge()),
  );
  vi.stubGlobal('fetch', fetchMock);
  const onSaved = vi.fn();
  render(
    <I18nProvider userLocale="ko">
      <ChallengeForm eventSlug="demo-ctf" initial={initial} onSaved={onSaved} />
    </I18nProvider>,
  );
  return { fetchMock, onSaved };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ChallengeForm', () => {
  it('신규 생성 폼 — 상태 필드가 기본값 "공개"로 렌더된다 (M1 갭 회귀)', () => {
    renderForm(null);
    const status = screen.getByLabelText('상태');
    expect(status).toBeInTheDocument();
    expect(status).toHaveValue('published');
    // 서버 열거형 4종 선택지 (라벨은ko 리소스)
    expect(screen.getByRole('option', { name: '초안 (참가자에게 미노출)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '공개 (참가자에게 노출)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '숨김' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '보관됨' })).toBeInTheDocument();
  });

  it('생성 제출 — POST 본문에 선택한 status가 포함된다', async () => {
    const { fetchMock, onSaved } = renderForm(null);
    fireEvent.change(screen.getByLabelText('제목'), { target: { value: 'Easy Pwn' } });
    fireEvent.change(screen.getByLabelText('슬러그'), { target: { value: 'easy-pwn' } });
    fireEvent.change(screen.getByLabelText('설명'), { target: { value: 'Warmup pwn' } });
    fireEvent.change(screen.getByLabelText('플래그 값'), { target: { value: 'FLAG{easy}' } });
    fireEvent.change(screen.getByLabelText('상태'), { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('button', { name: '문제 생성' }));

    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('/api/events/demo-ctf/challenges');
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body)) as { slug: string; status?: string };
    expect(body.slug).toBe('easy-pwn');
    expect(body.status).toBe('draft');
  });

  it('생성 제출 — 상태를 건드리지 않으면 기본 published로 전송된다', async () => {
    const { fetchMock, onSaved } = renderForm(null);
    fireEvent.change(screen.getByLabelText('제목'), { target: { value: 'Hello' } });
    fireEvent.change(screen.getByLabelText('슬러그'), { target: { value: 'hello' } });
    fireEvent.change(screen.getByLabelText('설명'), { target: { value: 'Tiny' } });
    fireEvent.change(screen.getByLabelText('플래그 값'), { target: { value: 'FLAG{hello}' } });
    fireEvent.click(screen.getByRole('button', { name: '문제 생성' }));

    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(init?.body)) as { status?: string };
    expect(body.status).toBe('published');
  });

  it('수정 모드 — initial.status가 초기 선택값이다', () => {
    renderForm(makeChallenge({ status: 'hidden' }));
    expect(screen.getByLabelText('상태')).toHaveValue('hidden');
    expect(screen.getByRole('heading', { name: '문제 수정' })).toBeInTheDocument();
  });
});