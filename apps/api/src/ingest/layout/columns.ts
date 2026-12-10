import { makeLine } from './lines.js';
import { wordCount } from './text.js';
import type { Line, Segment } from './types.js';

/* ------------------------------------------------------------------------------------------------
 * Two-column pages and reading order.
 *
 * A page is two-column when a vertical gutter in the middle half of the page is free of text on
 * almost every line, both sides carry several lines of prose, and the lines fill their column (which
 * is what tells a two-column article apart from a two-column table of short cells).
 * Lines that cross the gutter (a title spanning both columns, a full-width figure caption) split
 * the page into bands; each band is read left column first, then right column.
 * ---------------------------------------------------------------------------------------------- */

export interface Gutter {
  x0: number;
  x1: number;
}

export interface Flow {
  kind: 'full' | 'left' | 'right';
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

/** Splits a page's lines into flows in reading order (see module comment). */
export function splitIntoFlows(lines: readonly Line[], gutter: Gutter | null): Flow[] {
  if (!gutter) return lines.length ? [{ kind: 'full', lines: [...lines] }] : [];
  const mid = (gutter.x0 + gutter.x1) / 2;
  const flows: Flow[] = [];
  let left: Line[] = [];
  let right: Line[] = [];
  let full: Line[] = [];
  const flushBand = () => {
    if (left.length) flows.push({ kind: 'left', lines: left.sort((a, b) => a.y - b.y) });
    if (right.length) flows.push({ kind: 'right', lines: right.sort((a, b) => a.y - b.y) });
    left = [];
    right = [];
  };
  const flushFull = () => {
    if (full.length) flows.push({ kind: 'full', lines: full });
    full = [];
  };
  for (const line of lines) {
    const spanning = line.segments.some((s) => covers(s, mid));
    if (spanning) {
      flushBand();
      full.push(line);
      continue;
    }
    flushFull();
    const l = line.segments.filter((s) => s.x1 <= mid);
    const r = line.segments.filter((s) => s.x0 >= mid);
    if (l.length) left.push(makeLine(l));
    if (r.length) right.push(makeLine(r));
  }
  flushBand();
  flushFull();
  return flows;
}
