import { Fragment, type ReactNode } from 'react';

const INLINE_PATTERN = /(\*\*[^*]+\*\*|`[^`]+`)/g;

/** 인라인 마크업(**볼드**, `코드`)을 React 요소로 변환 — dangerouslySetInnerHTML 미사용 */
function renderInline(line: string): ReactNode {
  const parts = line.split(INLINE_PATTERN);
  return parts.map((part, index) => {
    if (/^\*\*[^*]+\*\*$/.test(part)) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    if (/^`[^`]+`$/.test(part)) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    return <Fragment key={index}>{part}</Fragment>;
  });
}

/**
 * 경량 마크다운 렌더러: 줄바꿈 → 단락, **볼드**, `인라인 코드`.
 * 문제 설명(description) 표시용 — 외부 의존성 없음.
 */
export function MarkdownLite({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <div className="markdown-lite">
      {lines.map((line, index) =>
        line.trim() === '' ? (
          <p key={index} aria-hidden="true">
            {' '}
          </p>
        ) : (
          <p key={index}>{renderInline(line)}</p>
        ),
      )}
    </div>
  );
}