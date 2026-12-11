/**
 * 관리자 UI 공용 클래스 상수 — 탭 간 테이블/셀렉트 스타일 일관성 보장.
 * 디자인 토큰(bg-surface, border-line, text-muted 등) 기반의 Tailwind 클래스만 사용한다.
 */

/** 네이티브 select — ui/select 트리거와 동일한 라인(높이/보더/포커스 링) */
export const selectClass =
  'h-10 w-full rounded-lg border border-line bg-surface px-3 text-sm text-fg transition-colors ' +
  'focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 ' +
  'disabled:cursor-not-allowed disabled:opacity-50';

/** 테이블 헤더 셀 — uppercase muted (관리자 테이블 공통) */
export const thClass =
  'px-3 py-2 text-left text-xs font-medium uppercase tracking-wide text-muted';

/** 테이블 본문 셀 */
export const tdClass = 'px-3 py-2 align-top text-sm text-fg';

/** 테이블 행 — 하단 보더 + 호버 강조 */
export const trClass =
  'border-b border-line transition-colors last:border-b-0 hover:bg-surface-2';

/** 테이블 스크롤 래퍼 — 모바일 가로 스크롤 폴백 */
export const tableWrapClass = 'overflow-x-auto rounded-xl border border-line bg-surface';

/** 폼 필드 그룹 — 라벨 + 컨트롤 세로 적재 */
export const fieldClass = 'flex flex-col gap-1.5';