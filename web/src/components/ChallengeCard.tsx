import { useId } from 'react';
import type { Challenge } from '@flagstorm/shared';
import { useI18n } from '../i18n';

type ChallengeCardData = Pick<
  Challenge,
  'title' | 'category' | 'points' | 'solveCount' | 'myStatus'
>;

const STATUS_ICONS: Record<'unsolved' | 'submitted' | 'solved', string> = {
  unsolved: '○',
  submitted: '◐',
  solved: '✓',
};

const STATUS_LABEL_KEYS: Record<'unsolved' | 'submitted' | 'solved', string> = {
  unsolved: 'board.statusUnsolved',
  submitted: 'board.statusSubmitted',
  solved: 'board.statusSolved',
};

/**
 * 문제 카드 (UX-2): 제목/카테고리/배점/풀이 수/내 상태(미해결·제출됨·해결됨) 표시.
 * 버튼으로 렌더되어 키보드로 접근 가능. 제네릭으로 완전한 Challenge 또는
 * 부분 데이터(Pick) 모두 허용.
 */
export function ChallengeCard<
  T extends Pick<
    Challenge,
    'title' | 'category' | 'points' | 'solveCount' | 'myStatus'
  >,
>({ challenge, onOpen }: { challenge: T; onOpen: (challenge: T) => void }) {
  const { t } = useI18n();
  const status = challenge.myStatus ?? 'unsolved';
  const detailsId = useId();
  const statusLabel = t(STATUS_LABEL_KEYS[status]);
  const pointsLabel = t('board.points', { points: challenge.points });

  return (
    <button
      type="button"
      className={`card challenge-card${status === 'solved' ? ' challenge-card-solved' : ''}`}
      onClick={() => onOpen(challenge)}
      aria-label={t('board.openChallenge', { title: challenge.title })}
      // aria-label이 카드 내용을 덮어쓰므로 배점/상태/카테고리는
      // aria-describedby로 보강한다 (NFR-4 — SR 정보 소실 방지)
      aria-describedby={detailsId}
    >
      <span className="challenge-head">
        <span className="challenge-title">{challenge.title}</span>
        <span className="challenge-points">{pointsLabel}</span>
      </span>
      <span className="challenge-meta">
        <span className={`solve-status solve-status-${status}`}>
          <span className="status-icon" aria-hidden="true">
            {STATUS_ICONS[status]}
          </span>
          {statusLabel}
        </span>
        {typeof challenge.solveCount === 'number' && (
          <span className="solve-count">{t('board.solvedBy', { count: challenge.solveCount })}</span>
        )}
      </span>
      <span id={detailsId} className="visually-hidden">
        {pointsLabel} · {statusLabel} · {challenge.category}
      </span>
    </button>
  );
}