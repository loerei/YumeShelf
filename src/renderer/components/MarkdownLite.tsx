import React from 'react';

export interface MarkdownLiteProps {
  markdown: string;
  className?: string;
  onOpenExternalUrl?: (url: string) => void | Promise<unknown>;
}

function sanitizeHttpUrl(rawUrl: string): string | null {
  try {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      return null;
    }
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

const INLINE_TOKEN_RE = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^()\s]+\))/g;

function renderInlineNodes(
  text: string,
  keyPrefix: string,
  onOpenExternalUrl?: (url: string) => void | Promise<unknown>
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let tokenIndex = 0;

  INLINE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${keyPrefix}-${tokenIndex++}`;

    if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\(([^()\s]+)\)$/.exec(token);
      if (linkMatch) {
        const [, label, rawHref] = linkMatch;
        const safeHref = sanitizeHttpUrl(rawHref);
        if (safeHref) {
          nodes.push(
            <a
              key={key}
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              onClick={
                onOpenExternalUrl
                  ? (event) => {
                      event.preventDefault();
                      void onOpenExternalUrl(safeHref);
                    }
                  : undefined
              }
            >
              {label}
            </a>
          );
        } else {
          nodes.push(label);
        }
      } else {
        nodes.push(token);
      }
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

export const MarkdownLite: React.FC<MarkdownLiteProps> = ({
  markdown,
  className,
  onOpenExternalUrl,
}) => {
  const normalized = String(markdown || '')
    .replace(/\r\n?/g, '\n')
    .trim();

  if (!normalized) {
    return null;
  }

  const lines = normalized.split('\n');
  const blocks: React.ReactNode[] = [];
  let paragraphLines: string[] = [];
  let listItems: string[] = [];
  let blockIndex = 0;

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const text = paragraphLines.map((line) => line.trim()).join(' ');
    paragraphLines = [];
    if (!text) return;
    const key = `p-${blockIndex++}`;
    blocks.push(
      <p key={key}>{renderInlineNodes(text, key, onOpenExternalUrl)}</p>
    );
  };

  const flushList = () => {
    if (listItems.length === 0) return;
    const items = listItems;
    listItems = [];
    const listKey = `ul-${blockIndex++}`;
    blocks.push(
      <ul key={listKey}>
        {items.map((item, idx) => (
          <li key={`${listKey}-${idx}`}>
            {renderInlineNodes(item, `${listKey}-${idx}`, onOpenExternalUrl)}
          </li>
        ))}
      </ul>
    );
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (!line) {
      flushParagraph();
      flushList();
      continue;
    }

    if (line.startsWith('#')) {
      let hashCount = 0;
      while (hashCount < line.length && line[hashCount] === '#') {
        hashCount++;
      }
      if (hashCount >= 1 && hashCount <= 3 && line[hashCount] === ' ') {
        flushParagraph();
        flushList();
        const titleText = line.slice(hashCount + 1).trim();
        const key = `h${hashCount}-${blockIndex++}`;
        const children = renderInlineNodes(titleText, key, onOpenExternalUrl);
        if (hashCount === 1) {
          blocks.push(<h1 key={key}>{children}</h1>);
        } else if (hashCount === 2) {
          blocks.push(<h2 key={key}>{children}</h2>);
        } else {
          blocks.push(<h3 key={key}>{children}</h3>);
        }
        continue;
      }
    }

    if (line.length >= 3 && line.replaceAll('-', '') === '') {
      flushParagraph();
      flushList();
      blocks.push(<hr key={`hr-${blockIndex++}`} />);
      continue;
    }

    if ((line.startsWith('- ') || line.startsWith('* ')) && line.length > 2) {
      flushParagraph();
      listItems.push(line.slice(2).trim());
      continue;
    }

    flushList();
    paragraphLines.push(line);
  }

  flushParagraph();
  flushList();

  if (className) {
    return <div className={className}>{blocks}</div>;
  }

  return <>{blocks}</>;
};
