import { makeLine } from './lines.js';
import { wordCount } from './text.js';
import type { Line, Segment } from './types.js';

/* ------------------------------------------------------------------------------------------------
 * Multi-column pages and reading order.
 *
 * A page is two-column when a vertical gutter in the middle half of the page is free of text on
 * almost every line, both sides carry several lines of prose, and the lines fill their column (which
 * is what tells a two-column article apart from a two-column table of short cells). Pages with
 * three or four columns (tax guides, newspapers, some reports) are found the same way, with one
 * gutter between each pair of columns.
 * Lines that cross a gutter (a title spanning the columns, a full-width figure caption) split
 * the page into bands; each band is read column by column, left to right.
 * ---------------------------------------------------------------------------------------------- */

export interface Gutter {
  x0: number;
  x1: number;
}

export interface Flow {
  /** 'left' is the first column and 'right' the last; a page of three or more has 'middle' ones between. */
  kind: 'full' | 'left' | 'middle' | 'right';
  lines: Line[];
}

const median = (values: number[]): number => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};

const covers = (seg: Segment, x: number) => seg.x0 < x - 0.5 && seg.x1 > x + 0.5;

/**
 * Finds the gutter of a two-column page, or null for single-column pages (and for tables, whose
 * cells are short and do not fill a column).
 */
export function findColumnGutter(lines: readonly Line[], pageWidth: number, bodySize: number): Gutter | null {
  if (lines.length < 8 || pageWidth <= 0) return null;
  const from = Math.floor(pageWidth * 0.25);
  const to = Math.ceil(pageWidth * 0.75);
  const cover: number[] = [];
  for (let x = from; x <= to; x++) {
    let c = 0;
    for (const line of lines) if (line.segments.some((s) => covers(s, x))) c++;
    cover.push(c);
  }
  const minCover = Math.min(...cover);
  if (minCover > lines.length * 0.3) return null;

  // Widest run of x positions at the minimum cover, preferring the one nearest the page centre.
  let best: { a: number; b: number } | null = null;
  let runStart = -1;
  for (let i = 0; i <= cover.length; i++) {
    const free = i < cover.length && cover[i] === minCover;
    if (free && runStart < 0) runStart = i;
    if (!free && runStart >= 0) {
      const a = from + runStart;
      const b = from + i - 1;
      const width = b - a;
      const centre = Math.abs((a + b) / 2 - pageWidth / 2);
      if (!best || width > best.b - best.a + 2 || (width >= best.b - best.a - 2 && centre < Math.abs((best.a + best.b) / 2 - pageWidth / 2))) {
        best = { a, b };
      }
      runStart = -1;
    }
  }
  if (!best || best.b - best.a < Math.max(6, 0.6 * bodySize)) return null;
  const mid = (best.a + best.b) / 2;

  const left: Segment[] = [];
  const right: Segment[] = [];
  let leftLines = 0;
  let rightLines = 0;
  for (const line of lines) {
    if (line.segments.some((s) => covers(s, mid))) continue; // spanning line
    const l = line.segments.filter((s) => s.x1 <= mid);
    const r = line.segments.filter((s) => s.x0 >= mid);
    if (l.length) leftLines++;
    if (r.length) rightLines++;
    left.push(...l);
    right.push(...r);
  }
  if (leftLines < 4 || rightLines < 4) return null;

  // Columns of prose: several words per line, and most lines fill the column width.
  if (median(left.map((s) => wordCount(s.text))) < 3 || median(right.map((s) => wordCount(s.text))) < 3) return null;
  const leftStart = Math.min(...left.map((s) => s.x0));
  const leftEnd = Math.max(...left.map((s) => s.x1));
  const rightStart = Math.min(...right.map((s) => s.x0));
  const rightEnd = Math.max(...right.map((s) => s.x1));
  const leftWidth = leftEnd - leftStart;
  const rightWidth = rightEnd - rightStart;
  if (leftWidth <= 0 || rightWidth <= 0) return null;
  const filled = (segs: Segment[], width: number) => segs.filter((s) => s.x1 - s.x0 >= 0.6 * width).length / segs.length;
  if (filled(left, leftWidth) < 0.4 || filled(right, rightWidth) < 0.4) return null;
  const content = rightEnd - leftStart;
  if (leftWidth < 0.25 * content || rightWidth < 0.25 * content) return null;
  return { x0: leftEnd, x1: rightStart };
}

/** The most columns a page is split into. Anything wider is far more likely to be a table. */
const MAX_COLUMNS = 4;
/** A page needs this many lines before it is read as three or more columns. */
const MIN_LINES_MULTI = 12;

/** A gutter of a multi-column page may be crossed by this share of the page's lines (titles, an intro across two columns). */
const MULTI_GUTTER_COVER = 0.2;

interface FreeRun {
  mid: number;
  width: number;
}

/**
 * Checks that the given gutter positions cut the page into columns of prose: every column holds
 * several lines of wrapped text that fill it, and the columns are about equally wide. That is what
 * tells columns of an article from the columns of a table. Returns the gutters, or null.
 */
function proseGutters(lines: readonly Line[], mids: readonly number[]): Gutter[] | null {
  const columns: Segment[][] = Array.from({ length: mids.length + 1 }, () => []);
  const lineCounts = new Array<number>(mids.length + 1).fill(0);
  for (const line of lines) {
    if (line.segments.some((s) => mids.some((mid) => covers(s, mid)))) continue; // spanning line
    const seen = new Set<number>();
    for (const s of line.segments) {
      const index = mids.filter((mid) => s.x0 >= mid).length;
      columns[index]?.push(s);
      seen.add(index);
    }
    for (const index of seen) lineCounts[index] = (lineCounts[index] ?? 0) + 1;
  }

  const bounds: Array<{ start: number; end: number }> = [];
  for (const [index, segs] of columns.entries()) {
    if ((lineCounts[index] ?? 0) < 4 || !segs.length) return null;
    if (median(segs.map((s) => wordCount(s.text))) < 3) return null;
    const start = Math.min(...segs.map((s) => s.x0));
    const end = Math.max(...segs.map((s) => s.x1));
    const width = end - start;
    if (width <= 0) return null;
    if (segs.filter((s) => s.x1 - s.x0 >= 0.6 * width).length / segs.length < 0.4) return null;
    bounds.push({ start, end });
  }
  const widths = bounds.map((b) => b.end - b.start);
  if (Math.max(...widths) > 1.6 * Math.min(...widths)) return null;

  const gutters: Gutter[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const left = bounds[i];
    const right = bounds[i + 1];
    if (!left || !right || right.start <= left.end) return null;
    gutters.push({ x0: left.end, x1: right.start });
  }
  return gutters;
}

/**
 * Finds the gutters of a page with three or four columns of prose. Stricter than the two-column
 * case, because a table with several columns of text looks similar (see proseGutters).
 */
function findMultiColumnGutters(lines: readonly Line[], pageWidth: number, bodySize: number): Gutter[] {
  if (lines.length < MIN_LINES_MULTI || pageWidth <= 0) return [];
  const from = Math.floor(pageWidth * 0.15);
  const to = Math.ceil(pageWidth * 0.85);
  const cover: number[] = [];
  for (let x = from; x <= to; x++) {
    let c = 0;
    for (const line of lines) if (line.segments.some((s) => covers(s, x))) c++;
    cover.push(c);
  }
  // Not every gutter is equally clear: the page that opens a chapter has an introduction running
  // across two of its three columns, so one gutter is crossed by a dozen lines and the other by none.
  const limit = Math.max(Math.min(...cover) + 1, lines.length * MULTI_GUTTER_COVER);
  const minWidth = Math.max(6, 0.6 * bodySize);

  let runs: FreeRun[] = [];
  let runStart = -1;
  for (let i = 0; i <= cover.length; i++) {
    const free = i < cover.length && (cover[i] ?? Infinity) <= limit;
    if (free && runStart < 0) runStart = i;
    if (!free && runStart >= 0) {
      const width = i - 1 - runStart;
      if (width >= minWidth) runs.push({ mid: from + (runStart + i - 1) / 2, width });
      runStart = -1;
    }
  }

  // A free strip can also be the indent of a bulleted list inside one column. Those are narrower
  // than the gutters, so when the columns do not hold up, drop the narrowest strip and look again.
  while (runs.length >= 2) {
    if (runs.length <= MAX_COLUMNS - 1) {
      const gutters = proseGutters(lines, runs.map((r) => r.mid));
      if (gutters) return gutters;
    }
    const narrowest = runs.reduce((a, b) => (b.width < a.width ? b : a));
    runs = runs.filter((r) => r !== narrowest);
  }
  return [];
}

/** The gutters between a page's columns, left to right: none for a single-column page or a table. */
export function findColumnGutters(lines: readonly Line[], pageWidth: number, bodySize: number): Gutter[] {
  const single = findColumnGutter(lines, pageWidth, bodySize);
  if (single) return [single];
  return findMultiColumnGutters(lines, pageWidth, bodySize);
}

/** Splits a page's lines into flows in reading order (see module comment). */
export function splitIntoFlows(lines: readonly Line[], gutter: Gutter | readonly Gutter[] | null): Flow[] {
  const gutters: readonly Gutter[] = gutter === null ? [] : 'x0' in gutter ? [gutter] : gutter;
  if (!gutters.length) return lines.length ? [{ kind: 'full', lines: [...lines] }] : [];
  const mids = gutters.map((g) => (g.x0 + g.x1) / 2);
  const last = mids.length;
  const flows: Flow[] = [];
  let columns: Line[][] = Array.from({ length: last + 1 }, () => []);
  let full: Line[] = [];
  /** The current band has ordinary column lines (not only text set aside from full-width lines). */
  let bandOpen = false;
  const flushBand = () => {
    columns.forEach((column, index) => {
      if (!column.length) return;
      const kind = index === 0 ? 'left' : index === last ? 'right' : 'middle';
      flows.push({ kind, lines: column.sort((a, b) => a.y - b.y) });
    });
    columns = Array.from({ length: last + 1 }, () => []);
    bandOpen = false;
  };
  const flushFull = () => {
    if (full.length) flows.push({ kind: 'full', lines: full });
    full = [];
  };
  const toColumns = (segments: readonly Segment[]) => {
    const parts: Segment[][] = Array.from({ length: last + 1 }, () => []);
    for (const s of segments) parts[mids.filter((mid) => s.x0 >= mid).length]?.push(s);
    parts.forEach((part, index) => {
      if (part.length) columns[index]?.push(makeLine(part));
    });
  };
  for (const line of lines) {
    const crossing = line.segments.filter((s) => mids.some((mid) => covers(s, mid)));
    if (crossing.length) {
      // The band of column text above ends here. Only what crosses a gutter is full-width: text
      // of another column on the same baseline (prose beside a wide caption or an introduction)
      // is set aside for its own column in the band that follows, so the full-width lines stay
      // together.
      if (bandOpen) flushBand();
      const within = line.segments.filter((s) => !crossing.includes(s));
      full.push(within.length ? makeLine(crossing) : line);
      toColumns(within);
      continue;
    }
    flushFull();
    bandOpen = true;
    toColumns(line.segments);
  }
  flushFull();
  flushBand();
  return flows;
}
