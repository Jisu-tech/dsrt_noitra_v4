import type { ReactNode } from "react";
import styles from "./markdown-content.module.css";

function safeHref(value: string): string | null {
  try {
    const url = new URL(value.trim());
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.toString() : null;
  } catch { return null; }
}

function InlineMarkdown({ value }: { value: string }) {
  const nodes: ReactNode[] = [];
  const pattern = /(\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)|`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|(?<!\*)\*([^*\n]+)\*(?!\*)|(?<!_)_([^_\n]+)_(?!_)|(https?:\/\/[^\s<]+))/gu;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    if (match.index > cursor) nodes.push(value.slice(cursor, match.index));
    const key = `inline-${match.index}`;
    if (match[2] !== undefined && match[3] !== undefined) {
      const href = safeHref(match[3]);
      nodes.push(href
        ? <a key={key} href={href} target={href.startsWith("http:") || href.startsWith("https:") ? "_blank" : undefined}
          rel="noopener noreferrer" referrerPolicy="no-referrer" title={match[4]}>{match[2]}</a>
        : <span key={key}>{match[2]}</span>);
    } else if (match[5] !== undefined) nodes.push(<code key={key} className={styles.inlineCode}>{match[5]}</code>);
    else if (match[6] !== undefined || match[7] !== undefined) nodes.push(<strong key={key}>{match[6] ?? match[7]}</strong>);
    else if (match[8] !== undefined) nodes.push(<del key={key}>{match[8]}</del>);
    else if (match[9] !== undefined || match[10] !== undefined) nodes.push(<em key={key}>{match[9] ?? match[10]}</em>);
    else if (match[11] !== undefined) {
      let href = match[11];
      while (/[.,!?;:]$/u.test(href)) href = href.slice(0, -1);
      const suffix = match[11].slice(href.length);
      const safe = safeHref(href);
      nodes.push(safe
        ? <a key={key} href={safe} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{href}</a>
        : href);
      if (suffix) nodes.push(suffix);
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length) nodes.push(value.slice(cursor));
  return <>{nodes}</>;
}

function splitTableRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  let escaped = false;
  for (const character of body) {
    if (character === "|" && !escaped) { cells.push(cell.trim()); cell = ""; continue; }
    if (character !== "\\" || escaped) cell += character;
    escaped = character === "\\" && !escaped;
  }
  cells.push(cell.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

function isListLine(line: string): boolean {
  return /^( {0,3})(?:[-+*]|\d{1,6}[.)])[ \t]+\S/u.test(line);
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  return /^ {0,3}#{1,6}[ \t]+/u.test(line)
    || /^ {0,3}(?:`{3,}|~{3,})/u.test(line)
    || /^ {0,3}>/u.test(line)
    || /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u.test(line)
    || isListLine(line)
    || (index + 1 < lines.length && line.includes("|") && isTableSeparator(lines[index + 1]!));
}

function renderBlocks(lines: string[], keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) { index += 1; continue; }
    const fence = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+.-]{0,32})\s*$/u.exec(line);
    if (fence) {
      const content: string[] = [];
      index += 1;
      while (index < lines.length && !new RegExp(`^ {0,3}${fence[1]![0]}{${fence[1]!.length},}\\s*$`, "u").test(lines[index]!)) {
        content.push(lines[index]!);
        index += 1;
      }
      if (index < lines.length) index += 1;
      nodes.push(<pre key={`${keyPrefix}-code-${index}`} className={styles.codeBlock}><code>{content.join("\n")}</code></pre>);
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/u.exec(line);
    if (heading) {
      const content = <InlineMarkdown value={heading[2]!} />;
      const key = `${keyPrefix}-heading-${index}`;
      const level = heading[1]!.length;
      nodes.push(level === 1 ? <h1 key={key}>{content}</h1> : level === 2 ? <h2 key={key}>{content}</h2>
        : level === 3 ? <h3 key={key}>{content}</h3> : level === 4 ? <h4 key={key}>{content}</h4>
          : level === 5 ? <h5 key={key}>{content}</h5> : <h6 key={key}>{content}</h6>);
      index += 1;
      continue;
    }
    if (/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u.test(line)) {
      nodes.push(<hr key={`${keyPrefix}-rule-${index}`} />);
      index += 1;
      continue;
    }
    if (/^ {0,3}>/u.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^ {0,3}>/u.test(lines[index]!)) {
        quote.push(lines[index]!.replace(/^ {0,3}>[ \t]?/u, ""));
        index += 1;
      }
      nodes.push(<blockquote key={`${keyPrefix}-quote-${index}`}>{renderBlocks(quote, `${keyPrefix}-quote-${index}`)}</blockquote>);
      continue;
    }
    if (index + 1 < lines.length && line.includes("|") && isTableSeparator(lines[index + 1]!)) {
      const headers = splitTableRow(line);
      const alignments = splitTableRow(lines[index + 1]!).map((cell) => cell.startsWith(":") && cell.endsWith(":") ? "center"
        : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : undefined);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && lines[index]!.includes("|") && lines[index]!.trim()) {
        rows.push(splitTableRow(lines[index]!));
        index += 1;
      }
      nodes.push(<div className={styles.tableWrap} key={`${keyPrefix}-table-${index}`}><table>
        <thead><tr>{headers.map((cell, cellIndex) => <th key={cellIndex} style={alignments[cellIndex] ? { textAlign: alignments[cellIndex] } : undefined}><InlineMarkdown value={cell} /></th>)}</tr></thead>
        <tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{headers.map((_, cellIndex) => <td key={cellIndex} style={alignments[cellIndex] ? { textAlign: alignments[cellIndex] } : undefined}><InlineMarkdown value={row[cellIndex] ?? ""} /></td>)}</tr>)}</tbody>
      </table></div>);
      continue;
    }
    if (isListLine(line)) {
      const first = /^( {0,3})([-+*]|\d{1,6}[.)])[ \t]+(.*)$/u.exec(line)!;
      const indent = first[1]!.length;
      const ordered = /^\d/u.test(first[2]!);
      const items: string[] = [];
      while (index < lines.length) {
        const item = /^( {0,3})([-+*]|\d{1,6}[.)])[ \t]+(.*)$/u.exec(lines[index]!);
        if (!item || item[1]!.length !== indent || /^\d/u.test(item[2]!) !== ordered) break;
        items.push(item[3]!);
        index += 1;
      }
      const key = `${keyPrefix}-list-${index}`;
      if (ordered) {
        const start = Number.parseInt(first[2]!, 10);
        nodes.push(<ol key={key} start={Number.isSafeInteger(start) ? start : 1}>{items.map((item, itemIndex) => <li key={itemIndex}><InlineMarkdown value={item} /></li>)}</ol>);
      } else nodes.push(<ul key={key}>{items.map((item, itemIndex) => <li key={itemIndex}><InlineMarkdown value={item} /></li>)}</ul>);
      continue;
    }
    const paragraph = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index]!.trim() && !isBlockStart(lines, index)) {
      paragraph.push(lines[index]!.trim());
      index += 1;
    }
    nodes.push(<p key={`${keyPrefix}-paragraph-${index}`}>{paragraph.map((part, partIndex) => <span key={partIndex}>{partIndex > 0 && <br />}<InlineMarkdown value={part} /></span>)}</p>);
  }
  return nodes;
}

/** Render common response Markdown as React nodes; raw HTML and remote images are never interpreted. */
export function MarkdownContent({ content }: { content: string }) {
  const lines = content.replace(/\r\n?/gu, "\n").split("\n");
  return <div className={`evaluated-answer-content ${styles.content}`}>{renderBlocks(lines, "response")}</div>;
}
