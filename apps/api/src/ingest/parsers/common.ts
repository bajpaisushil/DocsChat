import { looksNumeric, wordCount } from '../layout/text.js';
import { ParseError, type ParsedBlock, type ParsedDocument, type TableBlock } from '../types.js';

/* ------------------------------------------------------------------------------------------------
 * Helpers shared by the format parsers.
 * ---------------------------------------------------------------------------------------------- */

export const MESSAGES = {
  password: 'This PDF is password-protected. Remove the password and upload it again.',
  damaged: "This file looks damaged and couldn't be read.",
  noText: "We couldn't find any text in this document. If it's a scan, OCR could not read it.",
  empty: 'This file is empty.',
  transient: 'Something went wrong while reading this file. Try again.',
  encryptedOffice: 'This file is password-protected. Remove the password and upload it again.',
} as const;

/** Rows kept per table (CSV/XLSX); beyond this the document is truncated with a warning. */
export const MAX_TABLE_ROWS = 50_000;

/** Errors that say "the machine is out of something", not "the file is bad" — worth a retry. */
export function isResourceError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code ?? '';
  if (['ENOMEM', 'EMFILE', 'ENFILE', 'ENOSPC', 'EAGAIN', 'ERR_WORKER_OUT_OF_MEMORY'].includes(code)) return true;
  return err instanceof RangeError && /allocation|memory|Invalid array length|Invalid typed array length/i.test(err.message);
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted && err === signal.reason) return true;
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError') && !!signal?.aborted;
}

/** Wraps a library failure while reading the file: bad input -> permanent, resource trouble -> transient. */
export function damaged(err: unknown): ParseError {
  if (err instanceof ParseError) return err;
  if (isResourceError(err)) return new ParseError(MESSAGES.transient, false, { cause: err });
  return new ParseError(MESSAGES.damaged, true, { cause: err });
}

/** Collapses whitespace inside a table cell. */
export function cleanCell(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Builds a table block from raw rows: trims trailing empty rows/columns, pads every row to the
 * same width and takes the header from the first row when asked (`'first'`) or when it looks like one.
 */
export function makeTable(
  rawRows: readonly (readonly string[])[],
  opts: { header: 'first' | 'auto' | 'none'; caption?: string; page?: number | null },
): TableBlock | null {
  const rows = rawRows.map((r) => r.map((c) => cleanCell(c)));
  while (rows.length && rows[rows.length - 1]?.every((c) => !c)) rows.pop();
  while (rows.length && rows[0]?.every((c) => !c)) rows.shift();
  if (!rows.length) return null;
  let width = 0;
  for (const r of rows) {
    for (let i = r.length - 1; i >= 0; i--) {
      if (r[i]) {
        width = Math.max(width, i + 1);
        break;
      }
    }
  }
  if (!width) return null;
  const padded = rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
  let header: string[] | null = null;
  const first = padded[0];
  if (first && padded.length >= 2) {
    if (opts.header === 'first') header = first;
    else if (opts.header === 'auto' && headerLike(first, padded.slice(1))) header = first;
  }
  const body = header ? padded.slice(1) : padded;
  const block: TableBlock = { type: 'table', page: opts.page ?? null, header, rows: body };
  if (opts.caption) block.caption = opts.caption;
  return block;
}

/** A first row that is textual, mostly filled and short is treated as a header row. */
export function headerLike(first: readonly string[], body: readonly (readonly string[])[]): boolean {
  const filled = first.filter((c) => c.trim()).length;
  if (filled < Math.max(1, Math.ceil(first.length * 0.5))) return false;
  if (first.some((c) => looksNumeric(c) && !/^(?:19|20)\d\d$/.test(c.trim()))) return false;
  if (first.some((c) => wordCount(c) > 8)) return false;
  // Identical to a body row -> data, not a header.
  return !body.some((r) => r.join('|') === first.join('|'));
}

export function blockText(block: ParsedBlock): string {
  switch (block.type) {
    case 'heading':
    case 'paragraph':
      return block.text;
    case 'list':
      return block.items.join('\n');
    case 'table':
      return [block.header ?? [], ...block.rows].map((r) => r.join(' ')).join('\n');
  }
}

/** Assembles a ParsedDocument skeleton; parse.ts fills in stats-derived warnings. */
export function makeDocument(
  blocks: ParsedBlock[],
  extra: Partial<Pick<ParsedDocument, 'title' | 'pageCount' | 'warnings'>> & {
    ocrPages?: number[];
    unreadablePages?: number[];
  } = {},
): ParsedDocument {
  return {
    title: extra.title ?? null,
    pageCount: extra.pageCount ?? null,
    blocks,
    warnings: extra.warnings ?? [],
    stats: {
      tables: blocks.filter((b) => b.type === 'table').length,
      ocrPages: extra.ocrPages ?? [],
      unreadablePages: extra.unreadablePages ?? [],
      chars: blocks.reduce((n, b) => n + blockText(b).length, 0),
    },
  };
}

/** First level-1 heading (else first heading) near the start, used when metadata has no title. */
export function titleFromBlocks(blocks: readonly ParsedBlock[]): string | null {
  const early = blocks.slice(0, 40);
  const heading = early.find((b) => b.type === 'heading' && b.level === 1) ?? early.find((b) => b.type === 'heading');
  if (heading?.type !== 'heading') return null;
  const text = heading.text.replace(/\s+/g, ' ').trim();
  return text.length >= 2 && text.length <= 200 ? text : null;
}

/** Rejects junk metadata titles ("Untitled", "Microsoft Word - x.docx", file names, ids). */
export function goodMetadataTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.replace(/\s+/g, ' ').trim();
  if (t.length < 3 || t.length > 200) return null;
  if (/^(?:untitled|document\d*|title|slide \d+|microsoft (?:word|excel|powerpoint)\b|pdfkit)/i.test(t)) return null;
  if (/\.(?:pdf|docx?|xlsx?|txt|md|csv|rtf|odt|pptx?)$/i.test(t)) return null;
  if (!/\p{L}{2}/u.test(t)) return null;
  if (/^[\w-]{20,}$/.test(t)) return null; // ids / hashes
  return t;
}
