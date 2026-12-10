import { useCallback, useEffect, useRef, useState } from 'react';
import type { LeaderboardEntry, WsClientMessage, WsFeedItem, WsServerMessage } from '@flagstorm/shared';

export const WS_BASE_DELAY_MS = 1000;
export const WS_MAX_DELAY_MS = 30_000;
export const DEFAULT_MAX_FEED_ITEMS = 100;

export interface UseEventSocketOptions {
  /** 피드 리스트 상한 (기본 100) */
  maxFeedItems?: number;
}

export interface UseEventSocketResult {
  /** 최근 리더보드 스냅샷 (WS 수신 전이면 null) */
  leaderboard: LeaderboardEntry[] | null;
  /** 최근 피드 (최대 maxFeedItems개, 새 항목이 뒤에옴) */
  feed: WsFeedItem[];
  connected: boolean;
  /** 열려 있으면 메시지 전송 (그 외에는 noop) */
  send: (msg: WsClientMessage) => void;
}

/** location에서 이벤트 WebSocket URL 파생 (http→ws, https→wss) */
export function eventSocketUrl(
  eventSlug: string,
  loc: Pick<Location, 'protocol' | 'host'> = window.location,
): string {
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${loc.host}/ws?event=${encodeURIComponent(eventSlug)}`;
}

/** 지수 백오프: BASE * 2^attempt (상한 MAX), 지터 0.75~1.25배 */
export function nextBackoffDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(WS_MAX_DELAY_MS, WS_BASE_DELAY_MS * 2 ** attempt);
  const jitter = 0.75 + random() * 0.5;
  return Math.round(base * jitter);
}

/**
 * 이벤트 WebSocket 연결 훅.
 * - 오픈 시 leaderboard + feed 채널 자동 구독
 * - 연결 끊기면 지수 백오프(1s→30s 캡)로 재연결, 재연결 시 재구독
 * - 서버가 연결 시 최근 피드를 보내므로 항목 id 기준으로 중복 제거
 */
export function useEventSocket(eventSlug: string, options: UseEventSocketOptions = {}): UseEventSocketResult {
  const maxFeedItems = options.maxFeedItems ?? DEFAULT_MAX_FEED_ITEMS;

  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[] | null>(null);
  const [feed, setFeed] = useState<WsFeedItem[]>([]);
  const [connected, setConnected] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const attemptRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const seenFeedIdsRef = useRef<Set<string>>(new Set());

  const send = useCallback((msg: WsClientMessage) => {
    const ws = wsRef.current;
    // readyState 1 === OPEN (상수 의존 없이 동작 — 테스트 목 호환)
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(msg));
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    seenFeedIdsRef.current = new Set();
    let closedByCleanup = false;

    function handleMessage(raw: string) {
      let msg: WsServerMessage;
      try {
        msg = JSON.parse(raw) as WsServerMessage;
      } catch {
        return; // 손상된 프레임 무시
      }
      switch (msg.type) {
        case 'leaderboard':
          if (msg.eventSlug === eventSlug) setLeaderboard(msg.entries);
          break;
        case 'feed':
          if (msg.eventSlug !== eventSlug) break;
          appendFeed(msg.item);
          break;
        default:
          break; // announcement/instance/ack/error — 현재 화면에서 미사용
      }
    }

    function appendFeed(item: WsFeedItem) {
      if (item.id) {
        if (seenFeedIdsRef.current.has(item.id)) return; // 재연결 시 서버 재전송 중복 제거
        seenFeedIdsRef.current.add(item.id);
      }
      setFeed((prev) => [...prev, item].slice(-maxFeedItems));
    }

    function scheduleReconnect() {
      if (timerRef.current) clearTimeout(timerRef.current);
      const delay = nextBackoffDelay(attemptRef.current);
      attemptRef.current += 1;
      timerRef.current = setTimeout(connect, delay);
    }

    function connect() {
      const ws = new WebSocket(eventSocketUrl(eventSlug));
      wsRef.current = ws;

      ws.onopen = () => {
        if (!mountedRef.current) return;
        attemptRef.current = 0;
        setConnected(true);
        ws.send(
          JSON.stringify({
            type: 'subscribe',
            channels: [
              { kind: 'leaderboard', eventSlug },
              { kind: 'feed', eventSlug },
            ],
          } satisfies WsClientMessage),
        );
      };

      ws.onmessage = (ev: MessageEvent) => {
        if (!mountedRef.current) return;
        handleMessage(typeof ev.data === 'string' ? ev.data : String(ev.data));
      };

      ws.onerror = () => {
        // 오류 후 후속 close에서 재연결 스케줄
      };

      ws.onclose = () => {
        if (!mountedRef.current || closedByCleanup) return;
        setConnected(false);
        scheduleReconnect();
      };
    }

    connect();

    return () => {
      closedByCleanup = true;
      mountedRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const ws = wsRef.current;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      }
      wsRef.current = null;
    };
  }, [eventSlug, maxFeedItems]);

  return { leaderboard, feed, connected, send };
}