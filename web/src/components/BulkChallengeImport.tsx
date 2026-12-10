/**
 * 문제 대량 가져오기 — CSV 또는 JSON으로 여러 문제를 한 번에 가져온다.
 *
 * POST /events/:slug/challenges/import {challenges:[...]} 로 전송한다 (백엔드와
 * 조정된 shape — 이벤트 JSON 가져오기와 동일한 결과 카운트 반환으로 가정).
 *
 * 파싱 규칙:
 * - JSON: 배열[], 또는 {challenges:[...]} 객체. 각 항목은 문제 필드(title,
 *   slug, category, points, description, status).
 * - CSV: 헤더 행 + 데이터 행. 큰따옴표 필드(쉼표/따옴표 포함) 지원.
 *
 * 접근성(NFR-4): 입력에 라벨, 업로드 파일 input에 라벨, 결과 aria-live.
 * i18n(NFR-5): 모든 문자열은 t('ops.challengeImport.*') 키.
 */
import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ChallengeStatus, CreateChallengeRequest } from '@flagstorm/shared';
import { ApiError } from '../api/client';
import { adminApi, type ImportCounts } from '../api/adminClient';
import { useI18n } from '../i18n';

export interface BulkChallengeImportProps {
  /** 이벤트 슬러그 */
  slug: string;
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

/** 문제 대량 가져오기 섹션 — AdminPage에 임베드된다 */
export function BulkChallengeImport({ slug }: BulkChallengeImportProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const [dataText, setDataText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [result, setResult] = useState<ImportCounts | null>(null);

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setDataText(typeof reader.result === 'string' ? reader.result : '');
      setMessage(null);
      setResult(null);
    };
    reader.onerror = () => {
      setMessage({ kind: 'error', text: t('ops.challengeImport.error') });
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
        setMessage({ kind: 'error', text: t('ops.challengeImport.invalidData') });
        setResult(null);
        return;
      }
    } else {
      challenges = parseCsv(trimmed).map(recordToChallenge);
    }

    if (challenges.length === 0) {
      setMessage({ kind: 'error', text: t('ops.challengeImport.invalidData') });
      setResult(null);
      return;
    }

    setSubmitting(true);
    setMessage(null);
    setResult(null);
    try {
      const res = await adminApi.importChallenges(slug, challenges);
      setResult(res);
      setMessage({ kind: 'ok', text: t('ops.challengeImport.success') });
      void queryClient.invalidateQueries({ queryKey: ['challenges', slug] });
    } catch (err) {
      setMessage({
        kind: 'error',
        text:
          err instanceof ApiError && err.message ? err.message : t('ops.challengeImport.error'),
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="card" aria-labelledby="bulk-challenge-import-heading">
      <h2 id="bulk-challenge-import-heading" className="section-heading" style={{ marginTop: 0 }}>
        {t('ops.challengeImport.heading')}
      </h2>
      <p className="page-subheading">{t('ops.challengeImport.description')}</p>

      <form onSubmit={handleSubmit}>
        <div className="field">
          <label htmlFor="bulk-challenge-import-file">{t('ops.challengeImport.uploadFile')}</label>
          <input
            id="bulk-challenge-import-file"
            type="file"
            accept=".csv,.json,text/csv,application/json"
            onChange={handleFileChange}
          />
        </div>

        <div className="field">
          <label htmlFor="bulk-challenge-import-data">{t('ops.challengeImport.pasteData')}</label>
          <textarea
            id="bulk-challenge-import-data"
            value={dataText}
            onChange={(e) => setDataText(e.target.value)}
            rows={8}
            placeholder={t('ops.challengeImport.csvHint')}
            aria-describedby="bulk-challenge-import-hint"
          />
          <span id="bulk-challenge-import-hint" className="hint-cost">
            {t('ops.challengeImport.jsonHint')}
          </span>
        </div>

        {message && (
          <p
            className={message.kind === 'ok' ? 'field-error' : 'form-error'}
            role={message.kind === 'ok' ? 'status' : 'alert'}
            style={message.kind === 'ok' ? { color: 'var(--success)' } : undefined}
          >
            {message.text}
          </p>
        )}

        {result && (
          <ul className="hint-list" aria-live="polite" style={{ margin: '0.5rem 0' }}>
            <li className="hint-item">
              {t('ops.challengeImport.resultImported')}: <strong>{result.imported}</strong>
            </li>
            <li className="hint-item">
              {t('ops.challengeImport.resultUpserted')}: <strong>{result.upserted}</strong>
            </li>
            <li className="hint-item">
              {t('ops.challengeImport.resultSkipped')}: <strong>{result.skipped}</strong>
            </li>
          </ul>
        )}

        <button
          type="submit"
          className="btn btn-primary"
          disabled={submitting || dataText.trim() === ''}
        >
          {submitting ? t('ops.challengeImport.importing') : t('ops.challengeImport.submit')}
        </button>
      </form>
    </section>
  );
}

export default BulkChallengeImport;