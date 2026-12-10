import { joinWrappedLines, looksNumeric, wordCount } from './text.js';
import type { Line, Segment } from './types.js';

/* ------------------------------------------------------------------------------------------------
 * Table detection and reconstruction from positioned lines (one column flow at a time).
 *
 * 1. A table starts at a line with ≥ 2 segments. Column intervals are the union of the x-extents of
 *    the segments that fall into them (so left-, right- and centre-aligned columns all work).
 * 2. Following lines join while every segment falls into exactly one column (a segment spanning two
 *    columns — a paragraph after the table — ends it). Single-segment lines may join only inside an
 *    existing column (wrapped cell text) and only with tight line spacing at the end of the table.
 * 3. Lines are grouped into rows: with padded rows (mixed tight/loose spacing) tight spacing means
 *    "wrapped cell"; with uniform tight spacing a line continues the row above when its first cell
 *    is empty; with uniform loose spacing every line is a row.
 * 4. The first row is the header when it looks like one (different font, textual cells above numeric
 *    columns, short title-like cells).
 * 5. A table at the end of a page continues on the next page when the first lines there fit the same
 *    columns (a repeated header row is dropped).
 * ---------------------------------------------------------------------------------------------- */

export interface Column {
  x0: number;
  x1: number;
}

export interface TableDraft {
  columns: Column[];
  header: string[] | null;
  /** Body rows, one cell per column. */
  rows: string[][];
  lines: Line[];
  /** "Table 3: Fee schedule" line found right above the table, if any. */
  caption?: string;
}

export type FlowPart = { kind: 'text'; lines: Line[] } | { kind: 'table'; table: TableDraft };

export interface TableContext {
  bodySize: number;
}

export interface Continuation {
  rows: string[][];
  lines: Line[];
}

export interface SegmentFlowResult {
  /** Rows at the top of this flow that continue the previous page's table. */
  continuation: Continuation | null;
  parts: FlowPart[];
}

const tolerance = (size: number) => 0.25 * size;
/** Line spacing up to this many ems counts as "tight" (a wrapped line inside one cell). */
const TIGHT_EM = 1.35;
/** A table never spans a vertical gap larger than this many ems between two consecutive lines. */
const MAX_GAP_EM = 3.2;

const CAPTION_RE = /^(?:Table|TABLE|Tab\.)\s+[\dIVXA-Z]+(?:\.\d+)?\s*[.:–—-]?\s*\S/;

function overlapping(cols: readonly Column[], seg: Segment, tol: number): number[] {
  const hits: number[] = [];
  cols.forEach((c, i) => {
    if (seg.x0 < c.x1 + tol && seg.x1 > c.x0 - tol) hits.push(i);
  });
  return hits;
}

/** Adds a line to a column model; null if the line does not fit (a segment would span two columns). */
export function extendColumns(cols: readonly Column[], line: Line, tol: number, allowNew: boolean): Column[] | null {
  const next = cols.map((c) => ({ ...c }));
  for (const seg of line.segments) {
    const hits = overlapping(next, seg, tol);
    if (hits.length > 1) return null;
    const hit = hits[0];
    if (hit !== undefined) {
      const c = next[hit];
      if (!c) return null;
      c.x0 = Math.min(c.x0, seg.x0);
      c.x1 = Math.max(c.x1, seg.x1);
    } else {
      if (!allowNew) return null;
      next.push({ x0: seg.x0, x1: seg.x1 });
      next.sort((a, b) => a.x0 - b.x0);
    }
  }
  for (let i = 1; i < next.length; i++) {
    const a = next[i - 1];
    const b = next[i];
    if (a && b && a.x1 + tol > b.x0) return null;
  }
  return next;
}

function columnOf(cols: readonly Column[], seg: Segment): number {
  let best = 0;
  let bestScore = -Infinity;
  cols.forEach((c, i) => {
    const overlap = Math.min(c.x1, seg.x1) - Math.max(c.x0, seg.x0);
    const centre = (seg.x0 + seg.x1) / 2;
    const score = overlap > 0 ? overlap : -Math.min(Math.abs(centre - c.x0), Math.abs(centre - c.x1));
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  });
  return best;
}

export function cellsOf(line: Line, cols: readonly Column[]): string[] {
  const cells = cols.map(() => '');
  for (const seg of line.segments) {
    const i = columnOf(cols, seg);
    cells[i] = cells[i] ? `${cells[i]} ${seg.text}` : seg.text;
  }
  return cells;
}

const median = (values: number[]): number => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};

interface Row {
  cells: string[];
  font: string;
}

/** Groups table lines into rows, merging wrapped cell lines into the row they belong to. */
export function groupRows(lines: readonly Line[], cols: readonly Column[]): Row[] {
  if (!lines.length) return [];
  const size = median(lines.map((l) => l.size)) || 10;
  const tight = (d: number) => d <= TIGHT_EM * size;
  const deltas = lines.slice(1).map((l, i) => l.y - (lines[i]?.y ?? l.y));
  const body = deltas.slice(1);
  const mode = body.some(tight) && body.some((d) => !tight(d)) ? 'mixed' : body.length && body.every(tight) ? 'tight' : 'loose';

  const rows: Row[] = [];
  let current: Row | null = null;
  lines.forEach((line, k) => {
    const cells = cellsOf(line, cols);
    let newRow = true;
    if (current && k > 0) {
      const d = deltas[k - 1] ?? 0;
      const prevLine = lines[k - 1];
      if (k === 1 && prevLine && prevLine.font !== line.font && cells[0] !== '') newRow = true; // styled header row
      else if (mode === 'mixed') newRow = !tight(d);
      else if (mode === 'tight') {
        const prev: Row = current;
        // Numbers don't wrap: a second numeric value in the same column means a new row.
        const numericClash = cells.some((c, i) => c && looksNumeric(c) && looksNumeric(prev.cells[i] ?? ''));
        newRow = cells[0] !== '' || numericClash;
      } else newRow = !(tight(d) && cells[0] === '');
    }
    if (newRow || !current) {
      current = { cells, font: line.font };
      rows.push(current);
    } else {
      const row: Row = current;
      cells.forEach((c, i) => {
        if (c) row.cells[i] = joinWrappedLines([row.cells[i] ?? '', c]);
      });
    }
  });
  return rows;
}

/** Decides whether the first row is a header row. */
export function looksLikeHeader(rows: readonly string[][], rowFonts?: readonly string[]): boolean {
  const first = rows[0];
  if (!first || rows.length < 2) return false;
  const filled = first.filter((c) => c.trim()).length;
  if (filled < Math.max(2, Math.ceil(first.length * 0.6))) return false;
  if (first.some((c) => looksNumeric(c) && !/^(?:19|20)\d\d$/.test(c.trim()))) return false;
  if (first.some((c) => wordCount(c) > 8)) return false;
  let score = 0;
  if (rowFonts && rowFonts.length > 1) {
    const head = rowFonts[0];
    const bodyFonts = rowFonts.slice(1);
    if (head && bodyFonts.every((f) => f !== head)) score += 2;
  }
  const bodyRows = rows.slice(1);
  const numericColumn = first.some((h, c) => {
    const values = bodyRows.map((r) => r[c] ?? '').filter((v) => v.trim());
    return h.trim() !== '' && values.length > 0 && values.filter(looksNumeric).length / values.length >= 0.5;
  });
  if (numericColumn) score += 1;
  if (first.every((c) => !c.trim() || (wordCount(c) <= 4 && /^[\p{Lu}\d$€£#%(]/u.test(c.trim())))) score += 1;
  // Header cells rarely repeat in the body.
  if (bodyRows.some((r) => r.join('|') === first.join('|'))) score -= 2;
  return score >= 2;
}

function sameCells(a: readonly string[], b: readonly string[]): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  return a.length === b.length && a.every((c, i) => norm(c) === norm(b[i] ?? ''));
}

/** Drops columns that are empty in every row (and in the header). */
function dropEmptyColumns(table: TableDraft): TableDraft {
  const n = table.columns.length;
  const keep: number[] = [];
  for (let c = 0; c < n; c++) {
    const used = (table.header?.[c] ?? '').trim() !== '' || table.rows.some((r) => (r[c] ?? '').trim() !== '');
    if (used) keep.push(c);
  }
  if (keep.length === n) return table;
  return {
    ...table,
    columns: keep.map((c) => table.columns[c] ?? { x0: 0, x1: 0 }),
    header: table.header ? keep.map((c) => table.header?.[c] ?? '') : null,
    rows: table.rows.map((r) => keep.map((c) => r[c] ?? '')),
  };
}

/** Grows a run of table lines starting at `start`. Returns the indices of member lines and the final columns. */
function growTable(
  lines: readonly Line[],
  start: number,
  initial: readonly Column[],
  allowNewColumns: boolean,
): { members: number[]; cols: Column[] } {
  const first = lines[start];
  if (!first) return { members: [], cols: [...initial] };
  const size = first.size;
  const tol = tolerance(size);
  let cols = [...initial];
  const members = [start];
  for (let j = start + 1; j < lines.length; j++) {
    const line = lines[j];
    const prev = lines[j - 1];
    if (!line || !prev) break;
    if (line.size > size * 1.2) break; // a heading
    if (line.y - prev.y > MAX_GAP_EM * size) break;
    const multi = line.segments.length >= 2;
    const ext = extendColumns(cols, line, tol, allowNewColumns && multi);
    if (!ext) break;
    cols = ext;
    members.push(j);
  }
  // Trailing single-segment lines only stay when tightly spaced (a wrapped last cell).
  while (members.length > 1) {
    const last = members[members.length - 1];
    if (last === undefined) break;
    const line = lines[last];
    const prev = lines[last - 1];
    if (!line || !prev || line.segments.length >= 2) break;
    if (line.y - prev.y <= TIGHT_EM * size) break;
    members.pop();
  }
  return { members, cols };
}

function buildDraft(lines: readonly Line[], cols: Column[], withHeader: boolean): TableDraft {
  const rows = groupRows(lines, cols);
  const cells = rows.map((r) => r.cells);
  const header = withHeader && looksLikeHeader(cells, rows.map((r) => r.font)) ? (cells[0] ?? null) : null;
  return dropEmptyColumns({
    columns: cols,
    header,
    rows: header ? cells.slice(1) : cells,
    lines: [...lines],
  });
}

function isPlausibleTable(lines: readonly Line[], cols: readonly Column[]): boolean {
  if (cols.length < 2) return false;
  if (lines.filter((l) => l.segments.length >= 2).length < 2) return false;
  const rows = groupRows(lines, cols);
  return rows.filter((r) => r.cells.filter((c) => c.trim()).length >= 2).length >= 2;
}

/**
 * Splits one column flow into text runs and tables. `carry` is the column model of a table that
 * ended the previous page; matching rows at the top of this flow are returned as `continuation`.
 */
export function segmentFlow(lines: readonly Line[], _ctx: TableContext, carry?: readonly Column[] | null): SegmentFlowResult {
  let continuation: Continuation | null = null;
  let i = 0;

  const first = lines[0];
  if (carry && carry.length >= 2 && first && first.segments.length >= 2) {
    const tol = tolerance(first.size);
    const start = extendColumns(carry, first, tol, false);
    if (start) {
      const { members, cols } = growTable(lines, 0, start, false);
      const member = members.map((k) => lines[k]).filter((l): l is Line => !!l);
      const rows = groupRows(member, cols).map((r) => r.cells);
      if (rows.length) {
        continuation = { rows, lines: member };
        i = members.length;
      }
    }
  }

  const parts: FlowPart[] = [];
  let text: Line[] = [];
  const flushText = () => {
    if (text.length) parts.push({ kind: 'text', lines: text });
    text = [];
  };

  while (i < lines.length) {
    const line = lines[i];
    if (!line) break;
    if (line.segments.length >= 2) {
      const initial = extendColumns([], line, tolerance(line.size), true);
      if (initial) {
        const { members, cols } = growTable(lines, i, initial, true);
        const member = members.map((k) => lines[k]).filter((l): l is Line => !!l);
        if (isPlausibleTable(member, cols)) {
          let caption: string | undefined;
          const above = text[text.length - 1];
          if (above && CAPTION_RE.test(above.text) && wordCount(above.text) <= 16) {
            caption = above.text;
            text.pop();
          }
          flushText();
          const draft = buildDraft(member, cols, true);
          parts.push({ kind: 'table', table: caption ? { ...draft, caption } : draft });
          i += members.length;
          continue;
        }
      }
    }
    text.push(line);
    i++;
  }
  flushText();
  return { continuation, parts };
}

/** Appends continuation rows to a table from the previous page (dropping a repeated header row). */
export function appendContinuation(table: { header: string[] | null; rows: string[][] }, rows: readonly string[][]): number {
  const width = table.header?.length ?? table.rows[0]?.length ?? 0;
  let added = 0;
  rows.forEach((row, i) => {
    const cells = Array.from({ length: Math.max(width, row.length) }, (_, c) => row[c] ?? '').slice(0, Math.max(width, 1));
    if (i === 0 && table.header && sameCells(cells, table.header)) return;
    if (!cells.some((c) => c.trim())) return;
    table.rows.push(cells);
    added++;
  });
  return added;
}
