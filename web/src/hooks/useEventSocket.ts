import { useCallback, useEffect, useRef, useState } from 'react';
import type { LeaderboardEntry, WsClientMessage, WsFeedItem, WsServerMessage } from '@flagstorm/shared';

export const WS_BASE_DELAY_MS = 1000;
export const WS_MAX_DELAY_MS = 30_000;
export const DEFAULT_MAX_FEED_ITEMS = 100;
/**
 * 핸드셰이크 실패(오픈 전 close) 연속 N회 시 토큰을 드롭하고 익명 재시도 (M1).
 * 서버는 만료 토큰에 HTTP 401을 반환하나 브라우저 WS API는 close code 1006으로
 * 노출하므로 인증 실패를 코드별로 구분할 수 없다 — 연속 실패 카운트로 대체.
 */
export const WS_ANON_FALLBACK_AFTER_FAILURES = 3;
/**
 * 라이브니스 워치독 (M2): 이 시간 동안 onmessage 없으면 소켓을 강제 close →
 * 재연결(서버가 스냅샷 재전송으로 상태 재동기화). TCP 조용한 죽음(노태브
 * 슬리프/NAT 타임아웃)은 onclose 미발화로 'live' 배지가 낡은 데이터를 계속
 * 표시한다. 서버 ping(30s)은 브라우저 JS에서 관측 불가라 메시지 기준 감지.
 */
export const WS_LIVENESS_TIMEOUT_MS = 60_000;
/** 재전송 중복 제거용 id 집합 상한 (L1) — 서버 재전송 창(최근 피드)보다 충분히 크게 */
export const SEEN_FEED_IDS_CAP = 500;

export interface UseEventSocketOptions {
  /** 피드 리스트 상한 (기본 100) */
  maxFeedItems?: number;
  /**
   * 세션 토큰 — WS 인증. 서버 계약: 쿼리 `?token=` 우선, 없으면 쿠키
   * (브라우저가 핸드셰이크에 자동 동봉). 쿠키는 httpOnly라 JS에서 읽을 수
   * 없으므로 로그인 시 저장한 토큰을 쿼리로 전달한다.
   */
  token?: string | null;
  /** 라이브니스 워치독 임계 ms (기본 WS_LIVENESS_TIMEOUT_MS) */
  livenessTimeoutMs?: number;
}

/**
 * FR-R2 갭 충전 — subscribe에 "이 seq 이후 항목 재생" 요청 필드(fromSeq)를
 * 더한 확장 메시지. shared의 WsClientMessage는 건드리지 않고 훅 로컬에서
 * 확장한다 (공유 승격은 후속 권장). 서버는 미인지 필드를 무시하므로
 * fromSeq 지원 이전에도 기존 스냅샷 동작과 동일하게 동작한다.
 */
export interface SubscribeMessage
  extends Extract<WsClientMessage, { type: 'subscribe' }> {
  /** 이 seq 이후의 피드 항목 재생 요청 (미지정 시 최근 스냅샷만 수신) */
  fromSeq?: number;
}

export interface UseEventSocketResult {
  /** 최근 통합(overall) 리더보드 스냅샷 (WS 수신 전이면 null) */
  leaderboard: LeaderboardEntry[] | null;
  /**
   * 최근 페이즈별 리더보드 스냅샷 (M4 §5.3 — 서버가 phaseId와 함께 발행).
   * 통합 리더보드 메시지는 phaseId 없이 오므로 두 스냅샷이 분리 보관된다.
   */
  phaseLeaderboard: { phaseId: string; entries: LeaderboardEntry[] } | null;
  /** 최근 피드 (최대 maxFeedItems개, 새 항목이 뒤에옴) */
  feed: WsFeedItem[];
  connected: boolean;
  /** 열려 있으면 메시지 전송 (그 외에는 noop) */
  send: (msg: WsClientMessage) => void;
}

/**
 * location에서 이벤트 WebSocket URL 파생 (http→ws, https→wss).
 * 토큰이 있으면 `&token=` 쿼리를 붙인다 (서버 WS 인증: 쿼리 우선).
 */
export function eventSocketUrl(
  eventSlug: string,
  loc: Pick<Location, 'protocol' | 'host'> = window.location,
  token?: string | null,
): string {
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  let url = `${proto}//${loc.host}/ws?event=${encodeURIComponent(eventSlug)}`;
  if (token) {
    url += `&token=${encodeURIComponent(token)}`;
  }
  return url;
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
 * - 핸드셰이크 연속 실패 시 익명 연결로 폴백 (만료 토큰 무한 루프 방지, M1)
 * - 메시지 무수신 임계 초과 시 소켓 강제 종료 → 재연결 (M2)
 * - FR-R2: 마지막 수신 seq를 추적해 재구독 시 fromSeq로 갭 충전을 요청
 *   (서버가 fromSeq를 지원하지 않으면 스냅샷 동작 유지 — 하위 호환)
 */
export function useEventSocket(eventSlug: string, options: UseEventSocketOptions = {}): UseEventSocketResult {
  const maxFeedItems = options.maxFeedItems ?? DEFAULT_MAX_FEED_ITEMS;
  const token = options.token ?? null;
  const livenessTimeoutMs = options.livenessTimeoutMs ?? WS_LIVENESS_TIMEOUT_MS;

  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[] | null>(null);
  const [phaseLeaderboard, setPhaseLeaderboard] = useState<{
    phaseId: string;
    entries: LeaderboardEntry[];
  } | null>(null);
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
    // FR-R2: 마지막 수신 seq (연결/이벤트 단위 — 이벤트 전환 시 0으로 리셋)
    let lastSeenSeq = 0;

    function handleMessage(raw: string) {
      let msg: WsServerMessage;
      try {
        msg = JSON.parse(raw) as WsServerMessage;
      } catch {
        return; // 손상된 프레임 무시
      }
      switch (msg.type) {
        case 'leaderboard':
          if (msg.eventSlug !== eventSlug) break;
          // FR-R2: 시퀀스 피드(seq) 추적 — 재구독 시 갭 충전 요청에 사용
          if (typeof msg.seq === 'number' && msg.seq > lastSeenSeq) {
            lastSeenSeq = msg.seq;
          }
          // 서버 계약(M4 §5.3): 페이즈별 리더보드는 phaseId와 함께 발행된다.
          // phaseId가 있으면 페이즈 스냅샷, 없으면 통합 스냅샷으로 분리 보관 —
          // 페이즈 메시지가 통합 리더보드를 덮어쓰지 않는다.
          if (msg.phaseId) {
            setPhaseLeaderboard({ phaseId: msg.phaseId, entries: msg.entries });
          } else {
            setLeaderboard(msg.entries);
          }
          break;
        case 'feed':
          if (msg.eventSlug !== eventSlug) break;
          // FR-R2: 피드 seq 추적 (리더보드 스냅샷보다 피드가 권위 — 둘 다
          // 같은 currentFeedSeq 값이므로 max 추적으로 충분)
          if (typeof msg.seq === 'number' && msg.seq > lastSeenSeq) {
            lastSeenSeq = msg.seq;
          }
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
        // 집합 상한 (L1) — 장기간 이벤트에서 Set 무한 증가 방지.
        // 서버 재전송 창(연결 시 최근 피드)은 이보다 작아 FIFO eviction이 안전.
        if (seenFeedIdsRef.current.size > SEEN_FEED_IDS_CAP) {
          const overflow = seenFeedIdsRef.current.size - SEEN_FEED_IDS_CAP;
          const iterator = seenFeedIdsRef.current.values();
          for (let i = 0; i < overflow; i++) {
            const next = iterator.next();
            if (next.done) break;
            seenFeedIdsRef.current.delete(next.value);
          }
        }
      }
      setFeed((prev) => [...prev, item].slice(-maxFeedItems));
    }

    function scheduleReconnect() {
      if (timerRef.current) clearTimeout(timerRef.current);
      const delay = nextBackoffDelay(attemptRef.current);
      attemptRef.current += 1;
      timerRef.current = setTimeout(connect, delay);
    }

    // M1: 핸드셰이크 연속 실패 시 익명 모드 — 만료 토큰으로 영구 재시도 방지
    let authFailures = 0;
    let anonymousMode = false;
    // M2: 라이브니스 워치독 인터벌 (connect마다 교체 — cleanup에서 정리)
    let livenessTimer: ReturnType<typeof setInterval> | null = null;

    function stopLivenessTimer() {
      if (livenessTimer) {
        clearInterval(livenessTimer);
        livenessTimer = null;
      }
    }

    function connect() {
      const effectiveToken = anonymousMode ? null : token;
      const ws = new WebSocket(
        eventSocketUrl(eventSlug, window.location, effectiveToken),
      );
      wsRef.current = ws;
      // M2: 마지막 메시지 수신 시각 — 워치독이 무수신 시간을 판정한다
      let lastMessageAt = Date.now();
      let opened = false;

      ws.onopen = () => {
        if (!mountedRef.current) return;
        opened = true;
        authFailures = 0;
        attemptRef.current = 0;
        setConnected(true);
        const subscribe: SubscribeMessage = {
          type: 'subscribe',
          channels: [
            { kind: 'leaderboard', eventSlug },
            { kind: 'feed', eventSlug },
          ],
          // FR-R2: 재연결 시 마지막 수신 seq 이후 항목 재생을 요청해
          // 스냅샷(최근 20건)만으로 유실될 수 있는 피드 항목을 충전한다.
          // 서버가 fromSeq를 아직 무시하면 기존 스냅샷 동작과 동일하고,
          // 재생 항목의 중복은 항목 id dedup으로 안전하다.
          ...(lastSeenSeq > 0 ? { fromSeq: lastSeenSeq + 1 } : {}),
        };
        ws.send(JSON.stringify(subscribe));
      };

      ws.onmessage = (ev: MessageEvent) => {
        lastMessageAt = Date.now();
        if (!mountedRef.current) return;
        handleMessage(typeof ev.data === 'string' ? ev.data : String(ev.data));
      };

      ws.onerror = () => {
        // 오류 후 후속 close에서 재연결 스케줄
      };

      ws.onclose = () => {
        stopLivenessTimer();
        if (!mountedRef.current || closedByCleanup) return;
        setConnected(false);
        if (!opened) {
          // 오픈 전 close = 핸드셰이크 실패 (네트워크/인증 401 — 코드 미구분)
          authFailures += 1;
          if (authFailures >= WS_ANON_FALLBACK_AFTER_FAILURES && !anonymousMode) {
            anonymousMode = true;
            authFailures = 0;
          }
        }
        scheduleReconnect();
      };

      // M2: 임계시간 무수신 시 강제 close → onclose → 재연결(스냅샷 재동기화)
      stopLivenessTimer();
      livenessTimer = setInterval(() => {
        if (Date.now() - lastMessageAt > livenessTimeoutMs) {
          ws.close();
        }
      }, Math.min(15_000, Math.max(5_000, Math.floor(livenessTimeoutMs / 4))));
    }

    connect();

    return () => {
      closedByCleanup = true;
      mountedRef.current = false;
      stopLivenessTimer();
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
  }, [eventSlug, maxFeedItems, token, livenessTimeoutMs]);

  return { leaderboard, phaseLeaderboard, feed, connected, send };
}