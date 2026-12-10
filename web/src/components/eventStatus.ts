import type { EventStatus } from '@flagstorm/shared';

/**
 * 이벤트 상태 배지/라벨 공용 헬퍼 (UX-1, FR-O1) — HomePage/EventBoardPage/
 * AttackDefensePage/KingOfTheHillPage가 동일 매핑을 중복 정의하던 것을 통합.
 */

/** 이벤트 상태 → 배지 CSS 클래스 (global.css의 .badge-* 변형) */
export const STATUS_BADGE_CLASS: Record<EventStatus, string> = {
  draft: 'badge badge-draft',
  published: 'badge',
  live: 'badge badge-live',
  scoring: 'badge badge-live',
  finished: 'badge badge-finished',
  archived: 'badge badge-archived',
};

/**
 * 이벤트 상태 → i18n 라벨 키 (home.statusDraft 등 — ko/en 리소스에 1:1 존재).
 * 동적 키지만 EventStatus는 폐쇄 열거형이라 키 누락이 타입 수준에서 발생하지 않는다.
 */
export function eventStatusLabelKey(status: EventStatus): string {
  return `home.status${status.charAt(0).toUpperCase()}${status.slice(1)}`;
}

/**
 * 쓰기 액션(서비스/언덕 등) 가능 상태 — 서버 게이트(services.ts·hills.ts의
 * isSubmittableStatus)와 동일 조건: live/published에서만 허용.
 */
export function isActionableStatus(status: EventStatus): boolean {
  return status === 'live' || status === 'published';
}