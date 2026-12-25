"use client";

import type { ReactNode } from "react";

/**
 * Tiny safe markdown renderer — NEVER uses dangerouslySetInnerHTML and renders
 * any raw HTML tags (e.g. <script>, <img onerror=...>) strictly as plain text.
 * Supports: **bold**, `inline code`, bullet lists, numbered lists, line breaks.
 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;
  let lastIndex = 0;
  let partIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${partIdx}`} className="font-semibold text-tg-text">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={`${keyPrefix}-c-${partIdx}`}
          className="rounded bg-stone-200/80 px-1 py-0.5 font-mono text-[12px] text-stone-800"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
    partIdx += 1;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export type MarkdownBlock =
  | { kind: "p"; lines: string[] }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] };

export function parseSafeMarkdown(input: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const rawLines = input.replace(/\r\n/g, "\n").split("\n");
  let current: MarkdownBlock | null = null;

  const flush = () => {
    if (current) {
      blocks.push(current);
      current = null;
    }
  };

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flush();
      continue;
    }

    const ulMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (ulMatch) {
      if (!current || current.kind !== "ul") {
        flush();
        current = { kind: "ul", items: [] };
      }
      current.items.push(ulMatch[1]);
      continue;
    }

    const olMatch = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (olMatch) {
      if (!current || current.kind !== "ol") {
        flush();
        current = { kind: "ol", items: [] };
      }
      current.items.push(olMatch[1]);
      continue;
    }

    if (!current || current.kind !== "p") {
      flush();
      current = { kind: "p", lines: [] };
    }
    current.lines.push(trimmed);
  }
  flush();
  return blocks;
}

export default function SafeMarkdown({ content }: { content: string }) {
  const blocks = parseSafeMarkdown(content);
  if (blocks.length === 0) return null;

  return (
    <div className="space-y-2 text-tg-sm leading-relaxed text-tg-text break-words">
      {blocks.map((block, bIdx) => {
        if (block.kind === "ul") {
          return (
            <ul key={`ul-${bIdx}`} className="list-disc space-y-1 pl-5">
              {block.items.map((item, iIdx) => (
                <li key={`li-${bIdx}-${iIdx}`}>
                  {renderInline(item, `ul-${bIdx}-${iIdx}`)}
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === "ol") {
          return (
            <ol key={`ol-${bIdx}`} className="list-decimal space-y-1 pl-5">
              {block.items.map((item, iIdx) => (
                <li key={`li-${bIdx}-${iIdx}`}>
                  {renderInline(item, `ol-${bIdx}-${iIdx}`)}
                </li>
              ))}
            </ol>
          );
        }
        return (
          <p key={`p-${bIdx}`}>
            {block.lines.map((line, lIdx) => (
              <span key={`ln-${bIdx}-${lIdx}`}>
                {lIdx > 0 && <br />}
                {renderInline(line, `p-${bIdx}-${lIdx}`)}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}
