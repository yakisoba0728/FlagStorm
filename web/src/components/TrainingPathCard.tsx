import type {
  TrainingDifficulty,
  TrainingPath,
  TrainingProgressRow,
} from '../api/trainingClient';
import { useI18n } from '../i18n';

export interface TrainingPathCardProps {
  path: TrainingPath;
  /** 이 경로의 진행률 행 (없으면 전체 not_started) */
  rows: TrainingProgressRow[];
  /** 문제 진행 트리거 (시도/솔브/정답 공개) */
  onAdvance: (
    path: TrainingPath,
    challengeId: string,
    outcome: 'attempt' | 'solve' | 'reveal',
  ) => void | Promise<void>;
  /** 진행 중 (버튼 비활성) */
  advancing?: boolean;
  /** 액션 노출 여부 (미로그인이면 숨김) */
  canAct?: boolean;
}

/** 난이도 티어별 배지 키 (5단 — FR-T5 색상 코딩은 클래스로 위임) */
const DIFFICULTY_KEY: Record<TrainingDifficulty, string> = {
  beginner: 'training.difficultyBeginner',
  intermediate: 'training.difficultyIntermediate',
  advanced: 'training.difficultyAdvanced',
  expert: 'training.difficultyExpert',
  master: 'training.difficultyMaster',
};

const STATUS_KEY: Record<string, string> = {
  not_started: 'training.statusNotStarted',
  in_progress: 'training.statusInProgress',
  solved: 'training.statusSolved',
  revealed: 'training.statusRevealed',
};

/**
 * 학습 경로 카드 — FR-T1/T3: 이름, 난이도 티어 배지(5단), 진행 바(% 솔브),
 * XP 합계, 문제별 상태 아이콘 + 진행 액션.
 */
export function TrainingPathCard({
  path,
  rows,
  onAdvance,
  advancing = false,
  canAct = true,
}: TrainingPathCardProps) {
  const { t } = useI18n();
  const total = path.challenges.length;
  const rowByChallenge = new Map(rows.map((r) => [r.challengeId, r]));
  const solvedCount = rows.filter(
    (r) => r.status === 'solved' || r.status === 'revealed',
  ).length;
  const percent = total === 0 ? 0 : Math.round((solvedCount / total) * 100);
  const xpSum = rows.reduce((sum, r) => sum + r.xpAwarded, 0);

  return (
    <article className="challenge-card" data-testid={`training-path-${path.slug}`}>
      <div className="modal-header" style={{ marginBottom: '0.25rem' }}>
        <h3 className="challenge-title" style={{ margin: 0 }}>
          {path.name}
        </h3>
        <span className="badge" data-testid={`training-path-difficulty-${path.difficulty}`}>
          {t(DIFFICULTY_KEY[path.difficulty] ?? 'training.difficultyBeginner')}
        </span>
      </div>

      {path.description && <p className="challenge-meta">{path.description}</p>}

      <div
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={t('training.progressLabel')}
        data-testid="training-path-progress"
        style={{
          background: 'rgba(127,127,127,0.2)',
          borderRadius: '4px',
          height: '8px',
          margin: '0.5rem 0',
        }}
      >
        <div
          data-testid="training-path-progress-bar"
          style={{
            width: `${percent}%`,
            background: 'currentColor',
            borderRadius: '4px',
            height: '100%',
          }}
        />
      </div>

      <p
        className="challenge-meta"
        data-testid="training-path-stats"
        data-solved={solvedCount}
        data-total={total}
        data-xp={xpSum}
      >
        {t('training.pathProgress', { solved: solvedCount, total })}
        {' · '}
        {t('training.pathXp', { xp: xpSum })}
      </p>

      <ul style={{ listStyle: 'none', padding: 0, margin: '0.5rem 0' }}>
        {[...path.challenges]
          .sort((a, b) => a.order - b.order)
          .map((c) => {
            const row = rowByChallenge.get(c.challengeId);
            const status = row?.status ?? 'not_started';
            return (
              <li
                key={c.challengeId}
                data-testid={`training-path-challenge-${c.challengeId}`}
                style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.25rem' }}
              >
                <span aria-hidden="true">
                  {status === 'revealed' ? '◉' : status === 'solved' ? '●' : status === 'in_progress' ? '◐' : '○'}
                </span>
                <span data-testid={`training-path-challenge-status-${c.challengeId}`}>
                  {t(STATUS_KEY[status] ?? 'training.statusNotStarted')}
                </span>
                {row && (
                  <span className="chip" data-testid={`training-path-challenge-xp-${c.challengeId}`}>
                    {t('training.xpChip', { xp: row.xpAwarded })}
                  </span>
                )}
                {canAct && (
                  <span style={{ marginLeft: 'auto', display: 'flex', gap: '0.25rem' }}>
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={advancing}
                      aria-label={t('training.advanceAttemptAria')}
                      data-testid={`training-advance-attempt-${c.challengeId}`}
                      onClick={() => void onAdvance(path, c.challengeId, 'attempt')}
                    >
                      {t('training.advanceAttempt')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={advancing}
                      aria-label={t('training.advanceSolveAria')}
                      data-testid={`training-advance-solve-${c.challengeId}`}
                      onClick={() => void onAdvance(path, c.challengeId, 'solve')}
                    >
                      {t('training.advanceSolve')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={advancing}
                      aria-label={t('training.advanceRevealAria')}
                      data-testid={`training-advance-reveal-${c.challengeId}`}
                      onClick={() => void onAdvance(path, c.challengeId, 'reveal')}
                    >
                      {t('training.advanceReveal')}
                    </button>
                  </span>
                )}
              </li>
            );
          })}
      </ul>
    </article>
  );
}