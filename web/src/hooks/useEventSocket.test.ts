import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaderboardEntry, WsFeedItem } from '@flagstorm/shared';
import {
  eventSocketUrl,
  nextBackoffDelay,
  useEventSocket,
  WS_MAX_DELAY_MS,
} from './useEventSocket';

/** 테스트용 WebSocket 목 — 인스턴스를 수집해 open/message/close를 수동 trigger */
class MockWebSocket {
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = 0; // CONNECTING
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }

  // 테스트 헬퍼
  simulateOpen() {
    this.readyState = 1;
    this.onopen?.();
  }

  simulateMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  simulateDrop() {
    // 서버 측 비정상 종료 (재연결 대상)
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }
}

const ENTRY: LeaderboardEntry = {
  rank: 1,
  teamId: 't1',
  teamSlug: 'red',
  teamName: 'Red Team',
  total: 300,
  breakdown: { jeopardy: 300, attack: 0, defense: 0, koth: 0, bonus: 0, penalty: 0 },
};

const FEED_ITEM: WsFeedItem = {
  id: 'f1',
  at: '2026-12-10T00:00:00Z',
  kind: 'flag_solved',
  text: 'raw',
  teamSlug: 'red',
  challengeSlug: 'easy-pwn',
  points: 100,
};

describe('useEventSocket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    // 지터를 결정적으로: 0.75 + 0.5*0.5 = 1.0 → 지연 = 백오프 기본값
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('location에서 ws URL을 파생하고 마운트 시 연결한다', () => {
    renderHook(() => useEventSocket('demo'));
    expect(MockWebSocket.instances).toHaveLength(1);
    const { url } = MockWebSocket.instances[0];
    expect(url.startsWith('ws://') || url.startsWith('wss://')).toBe(true);
    expect(url).toContain('/ws?event=demo');
  });

  it('연결opened 시 leaderboard+feed 채널을 자동 구독한다', () => {
    const { result } = renderHook(() => useEventSocket('demo'));
    act(() => {
      MockWebSocket.instances[0].simulateOpen();
    });
    expect(result.current.connected).toBe(true);
    expect(MockWebSocket.instances[0].sent).toHaveLength(1);
    const sub = JSON.parse(MockWebSocket.instances[0].sent[0]);
    expect(sub).toEqual({
      type: 'subscribe',
      channels: [
        { kind: 'leaderboard', eventSlug: 'demo' },
        { kind: 'feed', eventSlug: 'demo' },
      ],
    });
  });

  it('재연결 시 마지막 수신 seq 이후 재생을 요청한다 (fromSeq, FR-R2)', () => {
    renderHook(() => useEventSocket('demo'));
    act(() => {
      MockWebSocket.instances[0].simulateOpen();
    });
    // 첫 구독에는 fromSeq가 없다 (수신 이력 없음 → 최근 스냅샷 요청)
    const firstSub = JSON.parse(MockWebSocket.instances[0].sent[0]);
    expect(firstSub.fromSeq).toBeUndefined();

    // seq 42 피드 수신 후 드롭 → 1초 백오프로 재연결
    act(() => {
      MockWebSocket.instances[0].simulateMessage({
        type: 'feed',
        seq: 42,
        eventSlug: 'demo',
        item: FEED_ITEM,
      });
    });
    act(() => {
      MockWebSocket.instances[0].simulateDrop();
      vi.advanceTimersByTime(1000);
    });
    expect(MockWebSocket.instances).toHaveLength(2);
    act(() => {
      MockWebSocket.instances[1].simulateOpen();
    });
    const reSub = JSON.parse(MockWebSocket.instances[1].sent[0]);
    expect(reSub.type).toBe('subscribe');
    // 갭 충전: 마지막 수신 seq(42) 다음(43)부터 재생 요청
    expect(reSub.fromSeq).toBe(43);
  });

  it('leaderboard 메시지를 상태에 반영한다', () => {
    const { result } = renderHook(() => useEventSocket('demo'));
    act(() => {
      MockWebSocket.instances[0].simulateOpen();
    });
    act(() => {
      MockWebSocket.instances[0].simulateMessage({
        type: 'leaderboard',
        seq: 1,
        eventSlug: 'demo',
        entries: [ENTRY],
      });
    });
    expect(result.current.leaderboard).toEqual([ENTRY]);
  });

  it('다른 이벤트의 리더보드 메시지는 무시한다', () => {
    const { result } = renderHook(() => useEventSocket('demo'));
    act(() => {
      MockWebSocket.instances[0].simulateOpen();
    });
    act(() => {
      MockWebSocket.instances[0].simulateMessage({
        type: 'leaderboard',
        seq: 1,
        eventSlug: 'other',
        entries: [ENTRY],
      });
    });
    expect(result.current.leaderboard).toBeNull();
  });

  it('피드 항목을 id로 중복 제거하며 누적한다', () => {
    const { result } = renderHook(() => useEventSocket('demo'));
    act(() => {
      MockWebSocket.instances[0].simulateOpen();
    });
    act(() => {
      MockWebSocket.instances[0].simulateMessage({
        type: 'feed',
        seq: 1,
        eventSlug: 'demo',
        item: FEED_ITEM,
      });
      // 재연결 시 서버가 재전송해도 중복 금지
      MockWebSocket.instances[0].simulateMessage({
        type: 'feed',
        seq: 1,
        eventSlug: 'demo',
        item: FEED_ITEM,
      });
    });
    expect(result.current.feed).toHaveLength(1);
    expect(result.current.feed[0]).toEqual(FEED_ITEM);
  });

  it('피드는 최대 100개로 캡된다', () => {
    const { result } = renderHook(() => useEventSocket('demo'));
    act(() => {
      MockWebSocket.instances[0].simulateOpen();
    });
    act(() => {
      for (let i = 0; i < 105; i++) {
        MockWebSocket.instances[0].simulateMessage({
          type: 'feed',
          seq: i + 1,
          eventSlug: 'demo',
          item: { ...FEED_ITEM, id: `f${i}` },
        });
      }
    });
    expect(result.current.feed).toHaveLength(100);
    // 최신 항목이 뒤에 유지됨
    expect(result.current.feed[99].id).toBe('f104');
    expect(result.current.feed[0].id).toBe('f5');
  });

  it('손상된 JSON 메시지는 무시하고 연결을 유지한다', () => {
    const { result } = renderHook(() => useEventSocket('demo'));
    act(() => {
      MockWebSocket.instances[0].simulateOpen();
    });
    act(() => {
      MockWebSocket.instances[0].onmessage?.({ data: '{not json' });
    });
    expect(result.current.connected).toBe(true);
    expect(result.current.leaderboard).toBeNull();
  });

  it('연결이 끊기면 지수 백오프(1s→2s→4s→8s→16s→30s 캡)로 재연결하고 재구독한다', () => {
    renderHook(() => useEventSocket('demo'));

    // 1차 드롭 (open 전): 1000ms 후 재연결
    act(() => {
      MockWebSocket.instances[0].simulateDrop();
      vi.advanceTimersByTime(999);
    });
    expect(MockWebSocket.instances).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(MockWebSocket.instances).toHaveLength(2);

    // 재연결 소켓이 열리면 재구독 + attempt 리셋
    act(() => {
      MockWebSocket.instances[1].simulateOpen();
    });
    expect(JSON.parse(MockWebSocket.instances[1].sent[0]).type).toBe('subscribe');

    // 2차 드롭: attempt 리셋 후이므로 1000ms
    act(() => {
      MockWebSocket.instances[1].simulateDrop();
      vi.advanceTimersByTime(1000);
    });
    expect(MockWebSocket.instances).toHaveLength(3);

    // 3차: 연속 실패 → 2000ms
    act(() => {
      MockWebSocket.instances[2].simulateDrop();
      vi.advanceTimersByTime(2000);
    });
    expect(MockWebSocket.instances).toHaveLength(4);

    // 4차: 4000ms
    act(() => {
      MockWebSocket.instances[3].simulateDrop();
      vi.advanceTimersByTime(4000);
    });
    expect(MockWebSocket.instances).toHaveLength(5);

    // 5차: 8000ms
    act(() => {
      MockWebSocket.instances[4].simulateDrop();
      vi.advanceTimersByTime(8000);
    });
    expect(MockWebSocket.instances).toHaveLength(6);

    // 6차: 16000ms
    act(() => {
      MockWebSocket.instances[5].simulateDrop();
      vi.advanceTimersByTime(16000);
    });
    expect(MockWebSocket.instances).toHaveLength(7);

    // 7차: 32000 → 30000 캡. 캡 미만이 아니라 정확히 30000ms에 재연결
    act(() => {
      MockWebSocket.instances[6].simulateDrop();
      vi.advanceTimersByTime(29999);
    });
    expect(MockWebSocket.instances).toHaveLength(7);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(MockWebSocket.instances).toHaveLength(8);
  });

  it('재연결 성공 시 connected가 true로 복구된다', () => {
    const { result } = renderHook(() => useEventSocket('demo'));
    act(() => {
      MockWebSocket.instances[0].simulateOpen();
      MockWebSocket.instances[0].simulateDrop();
    });
    expect(result.current.connected).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1000);
      MockWebSocket.instances[1].simulateOpen();
    });
    expect(result.current.connected).toBe(true);
  });

  it('언마운트 시 재연결 타이머를 정리한다', () => {
    const { unmount } = renderHook(() => useEventSocket('demo'));
    act(() => {
      MockWebSocket.instances[0].simulateDrop();
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    // cleanup 후 새 소켓이 추가되면 안 됨
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('nextBackoffDelay는 지수 증가 후 30초에서 캡된다', () => {
    expect(nextBackoffDelay(0, () => 0.5)).toBe(1000);
    expect(nextBackoffDelay(1, () => 0.5)).toBe(2000);
    expect(nextBackoffDelay(4, () => 0.5)).toBe(16000);
    expect(nextBackoffDelay(5, () => 0.5)).toBe(WS_MAX_DELAY_MS);
    expect(nextBackoffDelay(10, () => 0.5)).toBe(WS_MAX_DELAY_MS);
  });
});

describe('eventSocketUrl 토큰 (서버 WS 인증: 쿼리 ?token= 우선)', () => {
  const loc = { protocol: 'http:', host: 'localhost:5173' } as Pick<Location, 'protocol' | 'host'>;

  it('토큰 없으면 쿼리에 token이 없다', () => {
    const url = eventSocketUrl('demo-ctf', loc, null);
    expect(url).toBe('ws://localhost:5173/ws?event=demo-ctf');
    expect(url).not.toContain('token=');
  });

  it('토큰 있으면 &token= 쿼리를 붙인다 (인코딩 포함)', () => {
    const url = eventSocketUrl('demo-ctf', loc, 'abc.def_123-456');
    expect(url).toBe('ws://localhost:5173/ws?event=demo-ctf&token=abc.def_123-456');
    const special = eventSocketUrl('demo', loc, 'a b&c=d');
    expect(special).toContain('token=a%20b%26c%3Dd');
  });

  it('https면 wss:// 스킴', () => {
    const url = eventSocketUrl('demo', { protocol: 'https:', host: 'ctf.example.com' }, 'tok');
    expect(url).toBe('wss://ctf.example.com/ws?event=demo&token=tok');
  });

  it('훅에 token 옵션을 주면 연결 URL에 토큰이 실린다', () => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    renderHook(() => useEventSocket('demo', { token: 'session-token-1' }));
    expect(MockWebSocket.instances[0].url).toContain('event=demo');
    expect(MockWebSocket.instances[0].url).toContain('token=session-token-1');
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});