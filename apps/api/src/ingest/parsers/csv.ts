import Papa from 'papaparse';
import { ParseError, type ParseWarning, type ParsedDocument } from '../types.js';
import { MAX_TABLE_ROWS, MESSAGES, makeDocument, makeTable } from './common.js';
import { decodeText } from './text.js';

/* ------------------------------------------------------------------------------------------------
 * CSV: papaparse (delimiter auto-detected), first row = header, one table block captioned with the
 * file name. The chunker splits large tables by rows.
 * ---------------------------------------------------------------------------------------------- */

export function parseCsv(buf: Buffer, filename: string): ParsedDocument {
  const text = decodeText(buf);
  if (!text.trim()) throw new ParseError(MESSAGES.empty, true);
  const result = Papa.parse<string[]>(text, { skipEmptyLines: 'greedy', delimiter: '' });
  const rows = result.data.filter((r) => Array.isArray(r) && r.some((c) => String(c).trim()));
  if (!rows.length) throw new ParseError(MESSAGES.noText, true);

  const warnings: ParseWarning[] = [];
  let kept = rows;
  if (rows.length > MAX_TABLE_ROWS + 1) {
    kept = rows.slice(0, MAX_TABLE_ROWS + 1);
    warnings.push({
      code: 'truncated',
      message: `Only the first ${MAX_TABLE_ROWS.toLocaleString('en-US')} rows of ${(rows.length - 1).toLocaleString('en-US')} were processed.`,
    });
  }
  const table = makeTable(
    kept.map((r) => r.map((c) => String(c))),
    { header: 'first', caption: filename },
  );
  if (!table) throw new ParseError(MESSAGES.noText, true);
  return makeDocument([table], { warnings });
}
