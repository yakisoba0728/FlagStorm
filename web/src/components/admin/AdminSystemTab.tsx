/**
 * 시스템 탭 — 백업/복구 (FR-O5) + 이벤트 JSON 가져오기 (FR-P3) + 페이즈/규칙
 * 에디터 (AdminPhasesPanel / AdminRulesPanel).
 *
 * 복원은 파괴적 뮤테이션이므로 확인 다이얼로그를 거친다. 가져오기 결과는
 * 카운트(추가/갱신/건너뜀)로 구조적으로 표시한다.
 */
import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Database, Upload } from 'lucide-react';
import { ApiError } from '../../api/client';
import { adminApi, type BackupSnapshot, type ImportCounts } from '../../api/adminClient';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { EmptyState, ErrorState, Skeleton } from '../ui/feedback';
import { Input, Label, Textarea } from '../ui/field';
import { fieldClass } from './adminClasses';
import { AdminPhasesPanel } from './AdminPhasesPanel';
import { AdminRulesPanel } from './AdminRulesPanel';

export interface AdminSystemTabProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 시스템 탭 — 백업/복구 + 이벤트 가져오기 + 페이즈 + 규칙 */
export function AdminSystemTab({ slug }: AdminSystemTabProps) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();

  // ── 백업/복구 상태 ──
  const [creating, setCreating] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  /** 복원 확인 다이얼로그가 열린 스냅샷 */
  const [confirming, setConfirming] = useState<BackupSnapshot | null>(null);

  const backupsQuery = useQuery({
    queryKey: ['backups', slug],
    queryFn: () => adminApi.listBackups(slug),
    enabled: slug.length > 0,
  });

  const snapshots = backupsQuery.data ?? [];

  // ── 이벤트 가져오기 상태 ──
  const [jsonText, setJsonText] = useState('');
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<ImportCounts | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  async function handleCreateBackup() {
    if (creating) return;
    setCreating(true);
    try {
      await adminApi.createBackup(slug);
      toast.success(t('ops.backup.created'));
      await queryClient.invalidateQueries({ queryKey: ['backups', slug] });
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('ops.backup.createError'),
      );
    } finally {
      setCreating(false);
    }
  }

  async function handleRestore(snapshot: BackupSnapshot) {
    if (restoringId) return;
    setRestoringId(snapshot.id);
    try {
      await adminApi.restoreBackup(slug, snapshot.id);
      toast.success(t('ops.backup.restored'));
      setConfirming(null);
      // 복원은 이벤트 전체를 되돌린다 — 파생 쿼리 전체를 무효화 (M7)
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
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('ops.backup.restoreError'),
      );
    } finally {
      setRestoringId(null);
    }
  }

  function handleImportFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setJsonText(typeof reader.result === 'string' ? reader.result : '');
      setImportError(null);
      setImportResult(null);
    };
    reader.onerror = () => {
      setImportError(t('ops.eventImport.error'));
    };
    reader.readAsText(file);
  }

  async function handleImportSubmit(event: FormEvent) {
    event.preventDefault();
    if (importing || jsonText.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      setImportError(t('ops.eventImport.invalidJson'));
      setImportResult(null);
      return;
    }
    setImporting(true);
    setImportError(null);
    setImportResult(null);
    try {
      const res = await adminApi.importEvent(slug, parsed);
      setImportResult(res);
      toast.success(t('ops.eventImport.success'));
      void queryClient.invalidateQueries({ queryKey: ['challenges', slug] });
      void queryClient.invalidateQueries({ queryKey: ['event', slug] });
    } catch (err) {
      const message =
        err instanceof ApiError && err.message ? err.message : t('ops.eventImport.error');
      setImportError(message);
      toast.error(message);
    } finally {
      setImporting(false);
    }
  }

  const dateOpts: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 lg:grid-cols-2">
        {/* 백업 / 복구 (FR-O5) */}
        <Card aria-labelledby="backup-panel-heading">
          <CardHeader className="flex-row items-center justify-between gap-3">
            <CardTitle id="backup-panel-heading" className="flex items-center gap-2">
              <Database className="h-4 w-4 text-accent" aria-hidden />
              {t('ops.backup.heading')}
            </CardTitle>
            <Button
              type="button"
              size="sm"
              onClick={() => void handleCreateBackup()}
              disabled={creating}
            >
              {creating ? t('ops.backup.creating') : t('ops.backup.create')}
            </Button>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {backupsQuery.isError && (
              <ErrorState
                message={t('ops.backup.loadError')}
                onRetry={() => void backupsQuery.refetch()}
              />
            )}

            {backupsQuery.isPending && (
              <div className="flex flex-col gap-2" aria-busy="true">
                {Array.from({ length: 2 }).map((_, i) => (
                  <Skeleton key={i} className="h-12 w-full" />
                ))}
              </div>
            )}

            {backupsQuery.isSuccess && snapshots.length === 0 && (
              <EmptyState title={t('ops.backup.empty')} />
            )}

            {snapshots.length > 0 && (
              <ul className="flex list-none flex-col gap-2 p-0" aria-label={t('ops.backup.heading')}>
                {snapshots.map((snapshot) => (
                  <li
                    key={snapshot.id}
                    className="flex items-center justify-between gap-3 rounded-lg border border-line bg-surface-2/50 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-fg">
                        {snapshot.label ?? t('ops.backup.snapshotLabel', { id: snapshot.id })}
                      </p>
                      <p className="text-xs text-muted">
                        {t('ops.backup.createdAt', {
                          time: new Date(snapshot.createdAt).toLocaleString(locale, dateOpts),
                        })}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setConfirming(snapshot)}
                      aria-label={t('ops.backup.restore', {
                        label: snapshot.label ?? snapshot.id,
                      })}
                    >
                      {t('ops.backup.restoreShort')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {/* 이벤트 JSON 가져오기 (FR-P3) */}
        <Card aria-labelledby="event-import-heading">
          <CardHeader>
            <CardTitle id="event-import-heading" className="flex items-center gap-2">
              <Upload className="h-4 w-4 text-accent" aria-hidden />
              {t('ops.eventImport.heading')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleImportSubmit} className="flex flex-col gap-3">
              <p className="text-sm text-muted">{t('ops.eventImport.description')}</p>

              <div className={fieldClass}>
                <Label htmlFor="event-import-file">{t('ops.eventImport.uploadFile')}</Label>
                <Input
                  id="event-import-file"
                  type="file"
                  accept="application/json,.json"
                  onChange={handleImportFile}
                  className="file:mr-3 file:rounded-md file:border-0 file:bg-surface-2 file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-fg"
                />
              </div>

              <div className={fieldClass}>
                <Label htmlFor="event-import-json">{t('ops.eventImport.pasteJson')}</Label>
                <Textarea
                  id="event-import-json"
                  value={jsonText}
                  onChange={(e) => setJsonText(e.target.value)}
                  rows={6}
                  placeholder='{ "name": "...", "challenges": [...] }'
                  aria-describedby="event-import-json-hint"
                />
                <p id="event-import-json-hint" className="text-xs text-muted">
                  {t('ops.eventImport.jsonHint')}
                </p>
              </div>

              {importError && (
                <p className="text-sm text-danger" role="alert">
                  {importError}
                </p>
              )}

              {importResult && (
                <dl className="flex gap-6" aria-live="polite">
                  <div className="flex flex-col">
                    <dt className="text-xs uppercase tracking-wide text-muted">
                      {t('ops.eventImport.resultImported')}
                    </dt>
                    <dd className="text-lg font-semibold text-success tabular-nums">
                      {importResult.imported}
                    </dd>
                  </div>
                  <div className="flex flex-col">
                    <dt className="text-xs uppercase tracking-wide text-muted">
                      {t('ops.eventImport.resultUpserted')}
                    </dt>
                    <dd className="text-lg font-semibold text-fg tabular-nums">
                      {importResult.upserted}
                    </dd>
                  </div>
                  <div className="flex flex-col">
                    <dt className="text-xs uppercase tracking-wide text-muted">
                      {t('ops.eventImport.resultSkipped')}
                    </dt>
                    <dd className="text-lg font-semibold text-muted tabular-nums">
                      {importResult.skipped}
                    </dd>
                  </div>
                </dl>
              )}

              <div>
                <Button type="submit" disabled={importing || jsonText.trim() === ''}>
                  {importing ? t('ops.eventImport.importing') : t('ops.eventImport.submit')}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </div>

      {/* 페이즈 에디터 (M4 T8) */}
      <AdminPhasesPanel slug={slug} />

      {/* 채점 규칙 에디터 + 시뮬레이터 (FR-CU4) */}
      <AdminRulesPanel slug={slug} />

      {/* 복원 확인 다이얼로그 (파괴적) */}
      <Dialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open && restoringId === null) setConfirming(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {confirming
                ? t('ops.backup.restore', {
                    label: confirming.label ?? confirming.id,
                  })
                : t('ops.backup.heading')}
            </DialogTitle>
            <DialogDescription>{t('admin.restoreConfirm')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setConfirming(null)}
              disabled={restoringId !== null}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              onClick={() => confirming && void handleRestore(confirming)}
              disabled={restoringId !== null}
            >
              {restoringId !== null ? t('ops.backup.restoring') : t('ops.backup.restoreConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default AdminSystemTab;