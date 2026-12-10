/**
 * 이벤트 JSON 가져오기 (FR-P3) — 이벤트 전체 JSON을 멱등.import 한다.
 *
 * JSON을 붙여넣거나 파일로 업로드(파일 내용은 텍스트 영역에 채워짐)한 뒤
 * POST /events/:slug/import {json} 를 호출한다. 결과 카운트(추가/갱신/건너뜀)
 * 를 구조적으로 표시한다.
 *
 * 접근성(NFR-4): 입력에 라벨, 업로드 파일 input에 라벨, 결과 aria-live.
 * i18n(NFR-5): 모든 문자열은 t('ops.eventImport.*') 키.
 */
import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../api/client';
import { adminApi, type ImportCounts } from '../api/adminClient';
import { useI18n } from '../i18n';

export interface EventImportPanelProps {
  /** 이벤트 슬러그 */
  slug: string;
}

/** 이벤트 JSON 가져오기 섹션 — AdminPage에 임베드된다 */
export function EventImportPanel({ slug }: EventImportPanelProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const [jsonText, setJsonText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [result, setResult] = useState<ImportCounts | null>(null);

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setJsonText(typeof reader.result === 'string' ? reader.result : '');
      setMessage(null);
      setResult(null);
    };
    reader.onerror = () => {
      setMessage({ kind: 'error', text: t('ops.eventImport.error') });
    };
    reader.readAsText(file);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting || jsonText.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      setMessage({ kind: 'error', text: t('ops.eventImport.invalidJson') });
      setResult(null);
      return;
    }
    setSubmitting(true);
    setMessage(null);
    setResult(null);
    try {
      const res = await adminApi.importEvent(slug, parsed);
      setResult(res);
      setMessage({ kind: 'ok', text: t('ops.eventImport.success') });
      void queryClient.invalidateQueries({ queryKey: ['challenges', slug] });
      void queryClient.invalidateQueries({ queryKey: ['event', slug] });
    } catch (err) {
      setMessage({
        kind: 'error',
        text: err instanceof ApiError && err.message ? err.message : t('ops.eventImport.error'),
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="card" aria-labelledby="event-import-heading">
      <h2 id="event-import-heading" className="section-heading" style={{ marginTop: 0 }}>
        {t('ops.eventImport.heading')}
      </h2>
      <p className="page-subheading">{t('ops.eventImport.description')}</p>

      <form onSubmit={handleSubmit}>
        <div className="field">
          <label htmlFor="event-import-file">{t('ops.eventImport.uploadFile')}</label>
          <input
            id="event-import-file"
            type="file"
            accept="application/json,.json"
            onChange={handleFileChange}
          />
        </div>

        <div className="field">
          <label htmlFor="event-import-json">{t('ops.eventImport.pasteJson')}</label>
          <textarea
            id="event-import-json"
            value={jsonText}
            onChange={(e) => setJsonText(e.target.value)}
            rows={8}
            placeholder='{ "name": "...", "challenges": [...] }'
            aria-describedby="event-import-json-hint"
          />
          <span id="event-import-json-hint" className="hint-cost">
            {t('ops.eventImport.jsonHint')}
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
              {t('ops.eventImport.resultImported')}: <strong>{result.imported}</strong>
            </li>
            <li className="hint-item">
              {t('ops.eventImport.resultUpserted')}: <strong>{result.upserted}</strong>
            </li>
            <li className="hint-item">
              {t('ops.eventImport.resultSkipped')}: <strong>{result.skipped}</strong>
            </li>
          </ul>
        )}

        <button
          type="submit"
          className="btn btn-primary"
          disabled={submitting || jsonText.trim() === ''}
        >
          {submitting ? t('ops.eventImport.importing') : t('ops.eventImport.submit')}
        </button>
      </form>
    </section>
  );
}

export default EventImportPanel;