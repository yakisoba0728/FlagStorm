/**
 * 실시간 계층 계약 — Stream C가 구현, Stream A(API)와 채점 경로가 소비한다.
 * 전송: Redis pub/sub → WebSocket fan-out (조사 03 §5).
 */
import type {
  LeaderboardEntry,
  WsFeedItem,
  Announcement,
  Instance,
} from '@flagstorm/shared';

export interface RealtimePublisher {
  /**
   * 리더보드 전체 스냅샷 브로드캐스트 (증분 갱신 후).
   * phaseId (선택, M4 §5.3): 페이즈별 리더보드 갱신 시 해당 페이즈 ID를
   * WsLeaderboardMessage.phaseId로 실어 보낸다 — 통합 리더보드 발행은 생략.
   */
  publishLeaderboard(
    eventSlug: string,
    entries: LeaderboardEntry[],
    phaseId?: string,
  ): Promise<void>;
  /** 제출/채점 피드 항목 (시퀀스 번호는 구현체가 Redis INCR로 부여) */
  publishFeedItem(eventSlug: string, item: Omit<WsFeedItem, 'id'> & { id?: string }): Promise<void>;
  publishAnnouncement(eventSlug: string, announcement: Announcement): Promise<void>;
  publishInstanceUpdate(eventSlug: string, teamSlug: string, instance: Instance): Promise<void>;
}

/** 리더보드 집계 서비스 계약 (Stream C) */
export interface LeaderboardService {
  /** 채점 이벤트 1건을 Redis 집계에 반영 (멱등: 같은 이벤트 재반영 안전) */
  applyScoringEvent(
    eventId: string,
    ev: { teamId: string | null; type: string; pointsDelta: number; id: number },
  ): Promise<void>;
  /** 현재 리더보드 조회 (랭킹 포함) */
  getLeaderboard(
    eventSlug: string,
    myTeamId?: string,
  ): Promise<{ updatedAt: string; entries: LeaderboardEntry[]; myTeam: LeaderboardEntry | null }>;
  /** Redis aggregates → score_snapshots 플러시 (내구성) */
  snapshot(eventId: string): Promise<void>;
  /** 서버 재시작 시 원장에서 Redis 집계 복원 */
  restoreFromLedger(eventId: string): Promise<void>;
}