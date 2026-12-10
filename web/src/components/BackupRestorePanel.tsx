/**
 * 백업/복구 패널 (FR-O5) — 이벤트 상태 스냅샷 원클릭 백업과 복구.
 *
 * GET /events/:slug/backups 로 스냅샷 목록을 보고, "백업 생성" 버튼으로
 * POST /backup, 각 스냅샷의 "복원" 버튼으로 POST /restore {snapshotId} 를
 * 호출한다. 복원은 인라인 확인(현재 상태 덮어쓰기 경고) 후 실행한다.
 *
 * 접근성(NFR-4): 스냅샷 목록은 목록 요소, 확인/취소 버튼에 라벨, 결과
 * 메시지는 aria-live. i18n(NFR-5): 모든 문자열은 t('ops.backup.*') 키.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../api/client';
import { adminApi } from '../api/adminClient';
import { useI18n } from '../i18n';

export interface BackupRestorePanelProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 백업/복구 섹션 — AdminPage에 임베드된다 */
export function BackupRestorePanel({ slug }: BackupRestorePanelProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const [creating, setCreating] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  /** 인라인 복원 확인 중인 스냅샷 id */
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  // 확인 버튼이 "복원" 버튼을 교체하며 포커스가 유실되지 않도록 (WCAG 2.4.3)
  const confirmRef = useRef<HTMLButtonElement>(null);

  // 확인 UI가 열릴 때 확인 버튼으로 포커스 이동 (동시 확인은 1개 — confirmingId)
  useEffect(() => {
    if (confirmingId !== null) confirmRef.current?.focus();
  }, [confirmingId]);

  const backupsQuery = useQuery({
    queryKey: ['backups', slug],
    queryFn: () => adminApi.listBackups(slug),
    enabled: slug.length > 0,
  });

  const snapshots = backupsQuery.data ?? [];

  async function handleCreate() {
    if (creating) return;
    setCreating(true);
    setMessage(null);
    try {
      await adminApi.createBackup(slug);
      setMessage({ kind: 'ok', text: t('ops.backup.created') });
      await queryClient.invalidateQueries({ queryKey: ['backups', slug] });
    } catch (err) {
      setMessage({
        kind: 'error',
        text: err instanceof ApiError && err.message ? err.message : t('ops.backup.createError'),
      });
    } finally {
      setCreating(false);
    }
  }

  async function handleRestore(snapshotId: string) {
    if (restoringId) return;
    setRestoringId(snapshotId);
    setMessage(null);
    try {
      await adminApi.restoreBackup(slug, snapshotId);
      setMessage({ kind: 'ok', text: t('ops.backup.restored') });
      setConfirmingId(null);
      // 복원은 이벤트 전체를 되돌린다 — 스냅샷 목록뿐 아니라 이벤트 데이터
      // 파생 쿼리 전체를 무효화해야 낡은 화면이 남지 않는다 (M7)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['backups', slug] }),
        queryClient.invalidateQueries({ queryKey: ['event', slug] }),
        queryClient.invalidateQueries({ queryKey: ['challenges', slug] }),
        queryClient.invalidateQueries({ queryKey: ['teams', slug] }),
        queryClient.invalidateQueries({ queryKey: ['leaderboard', slug] }),
        queryClient.invalidateQueries({ queryKey: ['stats', slug] }),
        queryClient.invalidateQueries({ queryKey: ['phases', slug] }),
      ]);
    } catch (err) {
      setMessage({
        kind: 'error',
        text: err instanceof ApiError && err.message ? err.message : t('ops.backup.restoreError'),
      });
    } finally {
      setRestoringId(null);
    }
  }

  return (
    <section className="card" aria-labelledby="backup-panel-heading">
      <h2 id="backup-panel-heading" className="section-heading" style={{ marginTop: 0 }}>
        {t('ops.backup.heading')}
      </h2>

      <button
        type="button"
        className="btn btn-primary"
        onClick={handleCreate}
        disabled={creating}
      >
        {creating ? t('ops.backup.creating') : t('ops.backup.create')}
      </button>

      {message && (
        <p
          className={message.kind === 'ok' ? 'message-ok' : 'message-error'}
          role={message.kind === 'ok' ? 'status' : 'alert'}
        >
          {message.text}
        </p>
      )}

      {backupsQuery.isPending && <p>{t('common.loading')}</p>}
      {backupsQuery.isError && <p className="form-error">{t('ops.backup.loadError')}</p>}

      {backupsQuery.isSuccess && snapshots.length === 0 && (
        <p className="empty-state">{t('ops.backup.empty')}</p>
      )}

      {backupsQuery.isSuccess && snapshots.length > 0 && (
        <ul className="hint-list" style={{ margin: '1rem 0 0' }}>
          {snapshots.map((snapshot) => (
            <li key={snapshot.id} className="hint-item">
              <div className="challenge-head">
                <strong>{snapshot.label ?? t('ops.backup.snapshotLabel', { id: snapshot.id })}</strong>
                <span className="hint-cost">
                  {t('ops.backup.createdAt', {
                    time: new Date(snapshot.createdAt).toLocaleString(),
                  })}
                </span>
              </div>
              {confirmingId === snapshot.id ? (
                <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem' }}>
                  <button
                    type="button"
                    className="btn btn-small btn-primary"
                    ref={confirmRef}
                    onClick={() => void handleRestore(snapshot.id)}
                    disabled={restoringId !== null}
                  >
                    {restoringId === snapshot.id
                      ? t('ops.backup.restoring')
                      : t('ops.backup.restoreConfirmAction')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    onClick={() => setConfirmingId(null)}
                    disabled={restoringId !== null}
                  >
                    {t('common.cancel')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn-small"
                  style={{ marginTop: '0.5rem' }}
                  onClick={() => setConfirmingId(snapshot.id)}
                  aria-label={t('ops.backup.restore', {
                    label: snapshot.label ?? snapshot.id,
                  })}
                >
                  {t('ops.backup.restoreShort')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default BackupRestorePanel;