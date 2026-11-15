import { Fragment, useMemo } from 'react';
import type { ReactNode } from 'react';

export type SyntaxMode = 'json' | 'sse' | 'plain';

interface SyntaxCodeBlockProps {
  code: string;
  mode?: SyntaxMode;
  wrap?: boolean;
  showLineNumbers?: boolean;
  maxHeightClass?: string;
  ariaLabel?: string;
}

const JSON_TOKEN_RE =
  /("(?:\\u[\da-fA-F]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|[{}\[\]:,])/g;

function highlightJsonLine(line: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  JSON_TOKEN_RE.lastIndex = 0;

  while ((match = JSON_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }

    const token = match[0];
    const isKey = Boolean(match[2]);
    let cls = 'text-slate-800 dark:text-slate-200';

    if (isKey) {
      const colonIdx = token.lastIndexOf(':');
      const keyPart = token.slice(0, colonIdx);
      const restPart = token.slice(colonIdx);
      nodes.push(
        <Fragment key={`${match.index}-k`}>
          <span className="text-sky-700 dark:text-sky-300">{keyPart}</span>
          <span className="text-slate-500 dark:text-slate-400">{restPart}</span>
        </Fragment>,
      );
      lastIndex = match.index + token.length;
      continue;
    } else if (token.startsWith('"')) {
      cls = 'text-emerald-700 dark:text-emerald-300';
    } else if (token === 'true' || token === 'false') {
      cls = 'text-violet-700 dark:text-violet-300';
    } else if (token === 'null') {
      cls = 'text-rose-700 dark:text-rose-300';
    } else if (
      token === '{' ||
      token === '}' ||
      token === '[' ||
      token === ']' ||
      token === ':' ||
      token === ','
    ) {
      cls = 'text-slate-500 dark:text-slate-500';
    } else {
      cls = 'text-amber-700 dark:text-amber-300';
    }

    nodes.push(
      <span key={match.index} className={cls}>
        {token}
      </span>,
    );
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }

  return nodes.length > 0 ? nodes : [' '];
}

function highlightSseLine(line: string): ReactNode {
  if (!line.trim()) return ' ';

  const eventMatch = /^(\s*event:\s*)(.*)$/i.exec(line);
  if (eventMatch) {
    return (
      <>
        <span className="font-semibold text-sky-700 dark:text-sky-400">{eventMatch[1]}</span>
        <span className="text-amber-700 dark:text-amber-300">{eventMatch[2]}</span>
      </>
    );
  }

  const dataMatch = /^(\s*data:\s*)(.*)$/i.exec(line);
  if (dataMatch) {
    const prefix = dataMatch[1];
    const payload = dataMatch[2];
    if (payload.trim() === '[DONE]') {
      return (
        <>
          <span className="font-semibold text-emerald-700 dark:text-emerald-400">{prefix}</span>
          <span className="font-semibold text-violet-700 dark:text-violet-300">{payload}</span>
        </>
      );
    }
    return (
      <>
        <span className="font-semibold text-emerald-700 dark:text-emerald-400">{prefix}</span>
        {highlightJsonLine(payload)}
      </>
    );
  }

  const metaMatch = /^(\s*(?:id|retry):\s*)(.*)$/i.exec(line);
  if (metaMatch) {
    return (
      <>
        <span className="font-semibold text-slate-500 dark:text-slate-400">{metaMatch[1]}</span>
        <span className="text-amber-700 dark:text-amber-300">{metaMatch[2]}</span>
      </>
    );
  }

  return <span className="text-slate-700 dark:text-slate-300">{line}</span>;
}

export function SyntaxCodeBlock({
  code,
  mode = 'plain',
  wrap = false,
  showLineNumbers = true,
  maxHeightClass = 'max-h-[540px]',
  ariaLabel,
}: SyntaxCodeBlockProps) {
  const lines = useMemo(() => {
    const normalized = code ?? '';
    return normalized.length === 0 ? [''] : normalized.split('\n');
  }, [code]);

  return (
    <div
      role="region"
      aria-label={ariaLabel || 'Code viewer'}
      className={`${maxHeightClass} overflow-auto rounded-lg border border-slate-200 bg-slate-50 font-mono text-xs leading-relaxed text-slate-800 dark:border-slate-800/90 dark:bg-[#070B12] dark:text-slate-200`}
    >
      <div className={`min-w-full py-3 ${wrap ? '' : 'w-max'}`}>
        {lines.map((line, index) => (
          <div
            key={index}
            className="flex px-3 hover:bg-slate-200/40 dark:hover:bg-slate-800/35"
          >
            {showLineNumbers && (
              <span
                aria-hidden="true"
                className="w-9 shrink-0 select-none pr-3 text-right text-[11px] tabular-nums text-slate-400 dark:text-slate-600"
              >
                {index + 1}
              </span>
            )}
            <span
              className={`min-w-0 flex-1 ${
                wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
              }`}
            >
              {mode === 'json'
                ? highlightJsonLine(line)
                : mode === 'sse'
                  ? highlightSseLine(line)
                  : line || ' '}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
