import { logger } from '../logger.js';
import { MESSAGES, blockText, isAbortError, makeDocument } from './parsers/common.js';
import {
  ParseError,
  type FileKind,
  type ParseOptions,
  type ParseWarning,
  type ParsedBlock,
  type ParsedDocument,
} from './types.js';

/* ------------------------------------------------------------------------------------------------
 * parseDocument (contract: ParseDocumentFn in ./types.ts) — dispatches to the format parsers
 * (loaded lazily: pdfjs, exceljs and mammoth are heavy) and normalises the result:
 *   - library errors never escape: bad files -> ParseError(permanent), anything else ->
 *     ParseError(transient) so the job is retried; aborts are re-thrown untouched;
 *   - control characters (NUL breaks Postgres text columns) and empty blocks are removed;
 *   - stats are recomputed and the user-facing warnings added (OCR / unreadable pages, tables,
 *     low text).
 * ---------------------------------------------------------------------------------------------- */

const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENCRYPTED_PACKAGE = Buffer.from('EncryptedPackage', 'utf16le');

/** Removes control characters except tab and newlines. */
export function stripControlChars(text: string): string {
  let bad = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) {
      bad = true;
      break;
    }
  }
  if (!bad) return text;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) continue;
    out += text[i];
  }
  return out;
}

function cleanBlocks(blocks: readonly ParsedBlock[]): ParsedBlock[] {
  const out: ParsedBlock[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case 'heading':
      case 'paragraph': {
        const text = stripControlChars(b.text).trim();
        if (text) out.push({ ...b, text });
        break;
      }
      case 'list': {
        const items = b.items.map((i) => stripControlChars(i).trim()).filter(Boolean);
        if (items.length) out.push({ ...b, items });
        break;
      }
      case 'table': {
        const header = b.header ? b.header.map(stripControlChars) : null;
        const rows = b.rows.map((r) => r.map(stripControlChars)).filter((r) => r.some((c) => c.trim()));
        if (rows.length || header?.some((c) => c.trim())) {
          const table = { ...b, header, rows };
          if (b.caption) table.caption = stripControlChars(b.caption);
          out.push(table);
        }
        break;
      }
    }
  }
  return out;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function pageList(pages: readonly number[]): string {
  return pages.length <= 8 ? pages.join(', ') : `${pages.slice(0, 8).join(', ')} and ${pages.length - 8} more`;
}

/** Recomputes stats and appends the standard warnings (keeps parser-specific ones such as truncation). */
export function finalizeDocument(doc: ParsedDocument): ParsedDocument {
  const blocks = cleanBlocks(doc.blocks);
  if (!blocks.some((b) => blockText(b).trim())) throw new ParseError(MESSAGES.noText, true);
  const base = makeDocument(blocks, {
    title: doc.title ? stripControlChars(doc.title).trim() || null : null,
    pageCount: doc.pageCount,
    ocrPages: doc.stats.ocrPages,
    unreadablePages: doc.stats.unreadablePages,
  });
  const warnings: ParseWarning[] = doc.warnings.filter(
    (w) => !['scanned_pages_ocr', 'scanned_pages_unreadable', 'tables_detected', 'low_text'].includes(w.code),
  );
  const { ocrPages, unreadablePages, tables, chars } = base.stats;
  if (ocrPages.length) {
    warnings.push({
      code: 'scanned_pages_ocr',
      message: `${plural(ocrPages.length, 'page was', 'pages were')} scanned images and read with OCR (pages ${pageList(ocrPages)}). The text may contain recognition errors.`,
      pages: ocrPages,
    });
  }
  if (unreadablePages.length) {
    warnings.push({
      code: 'scanned_pages_unreadable',
      message: `${plural(unreadablePages.length, 'page has', 'pages have')} no readable text (pages ${pageList(unreadablePages)}), so answers can't use them.`,
      pages: unreadablePages,
    });
  }
  if (tables > 0) {
    warnings.push({
      code: 'tables_detected',
      message: `${plural(tables, 'table was', 'tables were')} detected; rows and columns were kept together.`,
    });
  }
  const pages = doc.pageCount ?? 0;
  if (chars < 200 || (pages >= 3 && chars / pages < 100)) {
    warnings.push({ code: 'low_text', message: 'Very little text could be extracted from this document, so answers may be limited.' });
  }
  return { ...base, warnings };
}

async function dispatch(buf: Buffer, kind: FileKind, opts: ParseOptions): Promise<ParsedDocument> {
  switch (kind) {
    case 'pdf': {
      const { parsePdf } = await import('./parsers/pdf.js');
      return parsePdf(buf, opts);
    }
    case 'docx': {
      const { parseDocx } = await import('./parsers/docx.js');
      return parseDocx(buf);
    }
    case 'xlsx': {
      const { parseXlsx } = await import('./parsers/xlsx.js');
      return parseXlsx(buf);
    }
    case 'csv': {
      const { parseCsv } = await import('./parsers/csv.js');
      return parseCsv(buf, opts.filename);
    }
    case 'txt':
    case 'md': {
      const { parseText } = await import('./parsers/text.js');
      return parseText(buf, kind);
    }
    default:
      throw new ParseError('This file type is not supported.', true);
  }
}

export async function parseDocument(buf: Buffer, kind: FileKind, opts: ParseOptions): Promise<ParsedDocument> {
  opts.signal?.throwIfAborted();
  if (!buf.length) throw new ParseError(MESSAGES.empty, true);
  if ((kind === 'docx' || kind === 'xlsx') && buf.subarray(0, 8).equals(OLE_MAGIC)) {
    // Password-protected Office files are OLE containers holding an "EncryptedPackage" stream.
    throw new ParseError(
      buf.includes(ENCRYPTED_PACKAGE)
        ? MESSAGES.encryptedOffice
        : `This looks like an old ${kind === 'docx' ? 'Word (.doc)' : 'Excel (.xls)'} file. Please save it as .${kind} and upload it again.`,
      true,
    );
  }
  const started = Date.now();
  try {
    opts.onProgress?.(0, 'parsing');
    const doc = finalizeDocument(await dispatch(buf, kind, opts));
    opts.onProgress?.(1, 'parsing');
    logger.debug(
      { kind, ms: Date.now() - started, blocks: doc.blocks.length, pages: doc.pageCount, tables: doc.stats.tables },
      'parse: done',
    );
    return doc;
  } catch (err) {
    if (isAbortError(err, opts.signal)) throw err;
    if (err instanceof ParseError) throw err;
    logger.warn({ kind, err: err instanceof Error ? err.name : 'unknown' }, 'parse: unexpected failure');
    throw new ParseError(MESSAGES.transient, false, { cause: err });
  }
}
