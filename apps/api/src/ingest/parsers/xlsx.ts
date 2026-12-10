import ExcelJS from 'exceljs';
import { ParseError, type ParseWarning, type ParsedBlock, type ParsedDocument } from '../types.js';
import { MAX_TABLE_ROWS, MESSAGES, damaged, makeDocument, makeTable } from './common.js';

/* ------------------------------------------------------------------------------------------------
 * XLSX: exceljs. One table block per non-empty sheet (caption = sheet name), first row = header.
 * Formulas -> cached results, dates -> ISO 8601, simple number formats (currency, thousands,
 * decimals, percent) applied so "$4,188.00" reads like it does in Excel. Empty leading/trailing
 * rows and empty columns are dropped; a lone title row above the header becomes part of the caption.
 * ---------------------------------------------------------------------------------------------- */

/** Applies simple Excel number formats; anything fancier falls back to the plain number. */
export function formatNumber(value: number, numFmt?: string): string {
  const plain = () => String(Number(value.toPrecision(15)));
  if (!numFmt || /^general$/i.test(numFmt) || numFmt === '@') return plain();
  const section = numFmt.split(';')[0] ?? '';
  const cleaned = section.replace(/"([^"]*)"/g, '$1').replace(/\[\$([^\]-]*)[^\]]*\]/g, '$1').replace(/\\(.)/g, '$1');
  if (/[ymdhs]/i.test(cleaned.replace(/[$€£¥₹]/g, ''))) return plain();
  const m = /^([^#0]*?)([#0,]*0[#0,]*)(?:\.(0+))?([^#0]*)$/.exec(cleaned.replace(/_.|\*./g, '').trim());
  if (!m) return plain();
  const prefix = (m[1] ?? '').trim();
  const decimals = (m[3] ?? '').length;
  const suffix = (m[4] ?? '').trim();
  const percent = suffix.includes('%');
  const grouping = (m[2] ?? '').includes(',');
  const n = percent ? value * 100 : value;
  const body = Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
    useGrouping: grouping,
  });
  return `${n < 0 ? '-' : ''}${prefix}${body}${suffix}`;
}

export function formatDate(d: Date): string {
  if (Number.isNaN(d.getTime())) return '';
  const iso = d.toISOString();
  return d.getUTCHours() || d.getUTCMinutes() || d.getUTCSeconds() ? iso.slice(0, 19) : iso.slice(0, 10);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** Renders any exceljs cell value as text. */
export function cellText(value: unknown, numFmt?: string): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return formatNumber(value, numFmt);
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return formatDate(value);
  if (isObject(value)) {
    if ('formula' in value || 'sharedFormula' in value) return cellText(value['result'], numFmt);
    if (Array.isArray(value['richText'])) {
      return value['richText'].map((r: unknown) => (isObject(r) && typeof r['text'] === 'string' ? r['text'] : '')).join('');
    }
    if (typeof value['text'] === 'string') return value['text'];
    if (typeof value['error'] === 'string') return value['error'];
  }
  return '';
}

function sheetRows(ws: ExcelJS.Worksheet): string[][] {
  const rows: string[][] = [];
  const rowCount = Math.min(ws.rowCount, MAX_TABLE_ROWS + 50);
  const colCount = ws.columnCount;
  for (let r = 1; r <= rowCount; r++) {
    const row = ws.getRow(r);
    const cells: string[] = [];
    for (let c = 1; c <= colCount; c++) {
      const cell = row.getCell(c);
      const value: unknown = cell.value;
      // cell.value drops falsy cached formula results (0, FALSE); cell.result keeps them.
      const shown = isObject(value) && ('formula' in value || 'sharedFormula' in value) ? cell.result : value;
      cells.push(cellText(shown, cell.numFmt).replace(/\s+/g, ' ').trim());
    }
    rows.push(cells);
  }
  // Drop columns that are empty everywhere (sheets often start at column B).
  const used = new Set<number>();
  for (const r of rows) r.forEach((c, i) => c && used.add(i));
  const keep = [...used].sort((a, b) => a - b);
  return rows.map((r) => keep.map((i) => r[i] ?? ''));
}

export async function parseXlsx(buf: Buffer): Promise<ParsedDocument> {
  const wb = new ExcelJS.Workbook();
  try {
    // exceljs types its input as an ArrayBuffer-like "Buffer"; hand it an exact copy of the bytes.
    await wb.xlsx.load(new Uint8Array(buf).buffer);
  } catch (err) {
    throw damaged(err);
  }
  const blocks: ParsedBlock[] = [];
  const warnings: ParseWarning[] = [];
  for (const ws of wb.worksheets) {
    let rows = sheetRows(ws);
    while (rows.length && rows[0]?.every((c) => !c)) rows.shift();
    // A single-cell title row ("Inventory 2026") above a wider table goes into the caption.
    const titles: string[] = [];
    const width = Math.max(0, ...rows.map((r) => r.filter(Boolean).length));
    while (width >= 3 && rows.length > 2 && (rows[0]?.filter(Boolean).length ?? 0) === 1) {
      titles.push(rows[0]?.find(Boolean) ?? '');
      rows = rows.slice(1);
      while (rows.length && rows[0]?.every((c) => !c)) rows.shift();
    }
    if (rows.length > MAX_TABLE_ROWS + 1) {
      warnings.push({
        code: 'truncated',
        message: `Only the first ${MAX_TABLE_ROWS.toLocaleString('en-US')} rows of sheet "${ws.name}" were processed.`,
      });
      rows = rows.slice(0, MAX_TABLE_ROWS + 1);
    } else if (ws.rowCount > MAX_TABLE_ROWS + 50) {
      warnings.push({ code: 'truncated', message: `Sheet "${ws.name}" was cut off after ${MAX_TABLE_ROWS.toLocaleString('en-US')} rows.` });
    }
    const caption = titles.length ? `${ws.name}: ${titles.join(' — ')}` : ws.name;
    const table = makeTable(rows, { header: 'first', caption });
    if (table) blocks.push(table);
  }
  if (!blocks.length) throw new ParseError(MESSAGES.noText, true);
  return makeDocument(blocks, { warnings });
}
