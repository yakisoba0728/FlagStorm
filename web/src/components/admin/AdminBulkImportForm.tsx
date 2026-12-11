/**
 * 문제 대량 가져오기 폼 — CSV 또는 JSON으로 여러 문제를 한 번에 가져온다.
 *
 * POST /events/:slug/challenges/import {challenges:[...]} 로 전송한다.
 * 파싱 규칙:
 * - JSON: 배열[], 또는 {challenges:[...]} 객체. 각 항목은 문제 필드(title,
 *   slug, category, points, description, status).
 * - CSV: 헤더 행 + 데이터 행. 큰따옴표 필드(쉼표/따옴표 포함) 지원.
 *
 * 성공 시 토스트 + 결과 카운트(추가/갱신/건너뜀)를 구조적으로 표시하고
 * challenges 쿼리를 무효화한다.
 */
import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { ChallengeStatus, CreateChallengeRequest } from '@flagstorm/shared';
import { ApiError } from '../../api/client';
import { adminApi, type ImportCounts } from '../../api/adminClient';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input, Label, Textarea } from '../ui/field';
import { fieldClass } from './adminClasses';

export interface AdminBulkImportFormProps {
  /** 이벤트 슬러그 */
  slug: string;
  /** 가져오기 성공 콜백 (부모가 다이얼로그를 닫는 데 사용) */
  onImported?: () => void;
}

const CHALLENGE_STATUSES: ChallengeStatus[] = ['draft', 'published', 'hidden', 'archived'];

/** 한 CSV 행을 필드 배열로 파싱 (따옴표 필드, 이스케이프된 "" 지원) */
function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

/** CSV 텍스트를 헤더 기반 레코드 배열로 파싱 */
function parseCsv(text: string): Array<Record<string, string>> {
  const lines = text.split(/\r\n|\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) return [];
  const headers = parseCsvLine(lines[0] ?? '').map((header) => header.trim());
  return lines.slice(1).map((line) => {
    const values = parseCsvLine(line);
    const record: Record<string, string> = {};
    headers.forEach((header, index) => {
      record[header] = (values[index] ?? '').trim();
    });
    return record;
  });
}

/** CSV 레코드를 문제 입력으로 매핑 */
function recordToChallenge(record: Record<string, string>): Partial<CreateChallengeRequest> {
  const challenge: Partial<CreateChallengeRequest> = {};
  if (record.title) challenge.title = record.title;
  if (record.slug) challenge.slug = record.slug;
  if (record.category) challenge.category = record.category;
  if (record.description) challenge.description = record.description;
  if (record.points) {
    const points = Number(record.points);
    if (!Number.isNaN(points)) challenge.points = points;
  }
  if (record.status && (CHALLENGE_STATUSES as string[]).includes(record.status)) {
    challenge.status = record.status as ChallengeStatus;
  }
  return challenge;
}

/** JSON(배열 또는 {challenges:[]})을 문제 입력 배열로 정규화 */
function jsonToChallenges(parsed: unknown): Array<Partial<CreateChallengeRequest>> {
  const arr = Array.isArray(parsed)
    ? parsed
    : ((parsed as { challenges?: unknown } | null)?.challenges as unknown);
  if (!Array.isArray(arr)) return [];
  return arr.filter(
    (item): item is Partial<CreateChallengeRequest> =>
      item !== null && typeof item === 'object',
  );
}

/** 문제 대량 가져오기 폼 — 챌린지 탭의 다이얼로그에 임베드된다 */
export function AdminBulkImportForm({ slug, onImported }: AdminBulkImportFormProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const [dataText, setDataText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<ImportCounts | null>(null);
  const [error, setError] = useState<string | null>(null);

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setDataText(typeof reader.result === 'string' ? reader.result : '');
      setError(null);
      setResult(null);
    };
    reader.onerror = () => {
      setError(t('ops.challengeImport.error'));
    };
    reader.readAsText(file);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting || dataText.trim() === '') return;

    const trimmed = dataText.trim();
    let challenges: Array<Partial<CreateChallengeRequest>>;
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        challenges = jsonToChallenges(JSON.parse(trimmed));
      } catch {
        setError(t('ops.challengeImport.invalidData'));
        setResult(null);
        return;
      }
    } else {
      challenges = parseCsv(trimmed).map(recordToChallenge);
    }

    if (challenges.length === 0) {
      setError(t('ops.challengeImport.invalidData'));
      setResult(null);
      return;
    }

    setSubmitting(true);
    setError(null);
    setResult(null);
    try {
      const res = await adminApi.importChallenges(slug, challenges);
      setResult(res);
      toast.success(t('ops.challengeImport.success'));
      void queryClient.invalidateQueries({ queryKey: ['challenges', slug] });
      onImported?.();
    } catch (err) {
      const message =
        err instanceof ApiError && err.message ? err.message : t('ops.challengeImport.error');
      setError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="mt-4 flex flex-col gap-4">
      <p className="text-sm text-muted">{t('ops.challengeImport.description')}</p>

      <div className={fieldClass}>
        <Label htmlFor="bulk-challenge-import-file">{t('ops.challengeImport.uploadFile')}</Label>
        <Input
          id="bulk-challenge-import-file"
          type="file"
          accept=".csv,.json,text/csv,application/json"
          onChange={handleFileChange}
          className="file:mr-3 file:rounded-md file:border-0 file:bg-surface-2 file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-fg"
        />
      </div>

      <div className={fieldClass}>
        <Label htmlFor="bulk-challenge-import-data">{t('ops.challengeImport.pasteData')}</Label>
        <Textarea
          id="bulk-challenge-import-data"
          value={dataText}
          onChange={(e) => setDataText(e.target.value)}
          rows={8}
          placeholder={t('ops.challengeImport.csvHint')}
          aria-describedby="bulk-challenge-import-hint"
        />
        <p id="bulk-challenge-import-hint" className="text-xs text-muted">
          {t('ops.challengeImport.jsonHint')}
        </p>
      </div>

      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}

      {result && (
        <dl className="flex gap-6" aria-live="polite">
          <div className="flex flex-col">
            <dt className="text-xs uppercase tracking-wide text-muted">
              {t('ops.challengeImport.resultImported')}
            </dt>
            <dd className="text-lg font-semibold text-success tabular-nums">{result.imported}</dd>
          </div>
          <div className="flex flex-col">
            <dt className="text-xs uppercase tracking-wide text-muted">
              {t('ops.challengeImport.resultUpserted')}
            </dt>
            <dd className="text-lg font-semibold text-fg tabular-nums">{result.upserted}</dd>
          </div>
          <div className="flex flex-col">
            <dt className="text-xs uppercase tracking-wide text-muted">
              {t('ops.challengeImport.resultSkipped')}
            </dt>
            <dd className="text-lg font-semibold text-muted tabular-nums">{result.skipped}</dd>
          </div>
        </dl>
      )}

      <div>
        <Button type="submit" disabled={submitting || dataText.trim() === ''}>
          {submitting ? t('ops.challengeImport.importing') : t('ops.challengeImport.submit')}
        </Button>
      </div>
    </form>
  );
}

export default AdminBulkImportForm;