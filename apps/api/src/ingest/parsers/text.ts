import { isAllCaps, joinWrappedLines, parseNumbering, wordCount } from '../layout/text.js';
import { ParseError, type ParsedBlock, type ParsedDocument } from '../types.js';
import { MESSAGES, makeDocument, makeTable, titleFromBlocks } from './common.js';

/* ------------------------------------------------------------------------------------------------
 * TXT and Markdown: ATX/setext headings, bullet/numbered lists, pipe tables, fenced code, quotes;
 * plain text becomes paragraphs split on blank lines (hard-wrapped lines are joined).
 * ---------------------------------------------------------------------------------------------- */

/** Decodes text bytes: UTF-8 (BOM stripped), UTF-16 with BOM, else Windows-1252 for legacy files. */
export function decodeText(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buf.subarray(3));
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;
const ATX_RE = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const SETEXT_RE = /^\s{0,3}(=+|-+)\s*$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const LIST_RE = /^(\s*)([-*+•]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const TABLE_DELIM_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{1,}:?\s*\|\s*$/;

/** Light inline markdown cleanup: emphasis, inline code, links and images. */
export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) => (label === url ? label : `${label} (${url})`))
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, '$1');
}

function splitPipeRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '\\' && t[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|') {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells.map((c) => stripInlineMarkdown(c.trim()));
}

/** A short single-line block in plain text that reads like a heading ("1. SCOPE", "TERMINATION"). */
function plainHeadingLevel(text: string): number | null {
  const t = text.trim();
  if (!t || wordCount(t) > 12 || /[.!?,;]$/.test(t)) return null;
  const numbering = parseNumbering(t);
  if (numbering) return numbering.kind === 'decimal' ? Math.min(6, numbering.depth) : 1;
  if (isAllCaps(t)) return 1;
  return null;
}

interface MdList {
  ordered: boolean;
  items: string[][];
}

/** Accumulates blocks while the line scanner walks the document. */
class BlockBuilder {
  readonly blocks: ParsedBlock[] = [];
  para: string[] = [];
  list: MdList | null = null;

  constructor(private readonly kind: 'txt' | 'md') {}

  flushPara(): void {
    if (this.para.length) {
      const text = joinWrappedLines(this.para.map(stripInlineMarkdown));
      const level = this.kind === 'txt' && this.para.length === 1 ? plainHeadingLevel(text) : null;
      if (text) this.blocks.push(level ? { type: 'heading', page: null, level, text } : { type: 'paragraph', page: null, text });
    }
    this.para = [];
  }

  flushList(): void {
    if (this.list?.items.length) {
      const items = this.list.items.map((it) => joinWrappedLines(it.map(stripInlineMarkdown))).filter(Boolean);
      if (items.length) this.blocks.push({ type: 'list', page: null, ordered: this.list.ordered, items });
    }
    this.list = null;
  }

  flush(): void {
    this.flushPara();
    this.flushList();
  }
}

export function parseMarkdownText(source: string, kind: 'txt' | 'md'): ParsedBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const b = new BlockBuilder(kind);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';

    const fence = FENCE_RE.exec(line);
    if (fence?.[1]) {
      b.flush();
      const marker = fence[1];
      const code: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith(marker)) {
        code.push(lines[i] ?? '');
        i++;
      }
      const text = code.join('\n').trim();
      if (text) b.blocks.push({ type: 'paragraph', page: null, text });
      continue;
    }

    if (!line.trim()) {
      b.flush();
      continue;
    }

    const atx = ATX_RE.exec(line);
    if (atx?.[1]) {
      b.flush();
      const text = stripInlineMarkdown(atx[2] ?? '').trim();
      if (text) b.blocks.push({ type: 'heading', page: null, level: atx[1].length, text });
      continue;
    }

    const setext = SETEXT_RE.exec(line);
    if (setext?.[1] && b.para.length && !b.list) {
      const text = joinWrappedLines(b.para.map(stripInlineMarkdown));
      b.para = [];
      if (text) b.blocks.push({ type: 'heading', page: null, level: setext[1].startsWith('=') ? 1 : 2, text });
      continue;
    }

    if (HR_RE.test(line)) {
      b.flush();
      continue;
    }

    const next = lines[i + 1] ?? '';
    if (line.includes('|') && TABLE_DELIM_RE.test(next)) {
      b.flush();
      const rows: string[][] = [splitPipeRow(line)];
      i += 2;
      while (i < lines.length && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim()) {
        rows.push(splitPipeRow(lines[i] ?? ''));
        i++;
      }
      i--;
      const table = makeTable(rows, { header: rows.length > 1 ? 'first' : 'none' });
      if (table) b.blocks.push(table);
      continue;
    }

    const item = LIST_RE.exec(line);
    if (item?.[2] && item[3] !== undefined) {
      b.flushPara();
      const ordered = /\d/.test(item[2]);
      // Nested items (indented) stay in the current list; a different top-level marker starts a new list.
      if (!b.list || (b.list.ordered !== ordered && (item[1] ?? '').length === 0)) {
        b.flushList();
        b.list = { ordered, items: [] };
      }
      b.list.items.push([item[3]]);
      continue;
    }

    const quote = QUOTE_RE.exec(line);
    const content = quote ? (quote[1] ?? '') : line;
    if (b.list && /^\s+\S/.test(line)) {
      // Indented continuation of the last list item.
      b.list.items[b.list.items.length - 1]?.push(content.trim());
      continue;
    }
    b.flushList();
    b.para.push(content.trim());
  }
  b.flush();
  return b.blocks;
}

export function parseText(buf: Buffer, kind: 'txt' | 'md'): ParsedDocument {
  const text = decodeText(buf);
  if (!text.trim()) throw new ParseError(MESSAGES.empty, true);
  const blocks = parseMarkdownText(text, kind);
  if (!blocks.length) throw new ParseError(MESSAGES.noText, true);
  const firstH1 = blocks.find((b) => b.type === 'heading' && b.level === 1);
  return makeDocument(blocks, {
    title: kind === 'md' ? (firstH1?.type === 'heading' ? firstH1.text : titleFromBlocks(blocks)) : null,
  });
}
