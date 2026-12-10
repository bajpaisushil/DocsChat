import { makeLine } from './lines.js';
import type { Line, PageLines } from './types.js';

/* ------------------------------------------------------------------------------------------------
 * Page furniture: running headers, footers and page numbers.
 *
 * A line is furniture when it sits in the top or bottom band of the page and either
 *   - is a bare page number ("3", "Page 3 of 10", "- 3 -", "iv"), or
 *   - repeats (same text once digits are replaced by '#', near the same y) on ≥ 50% of pages
 *     and on at least 3 pages. Numbers that differ between pages must move in step with the page
 *     number ("Page 3 of 9"); "4. Results for district 17" at the top of every page is content.
 * Lines that line up with a neighbouring row (a table header repeated on every page) are content.
 * ---------------------------------------------------------------------------------------------- */

/** Fraction of the page height at the top and bottom where furniture may live. */
const BAND = 0.14;
/** Only the first/last few lines of a page are candidates (body text never is). */
const MAX_CANDIDATES_PER_EDGE = 3;

const PAGE_NUMBER_RE =
  /^(?:(?:page|p\.|pg\.?|seite|página|pagina)\s*)?[-–—([]?\s*\d{1,4}\s*[-–—)\]]?(?:\s*(?:of|\/|de|von|sur)\s*\d{1,4})?$/i;
const ROMAN_PAGE_RE = /^[-–—(]?\s*(?=[ivxlc])(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})\s*[-–—)]?$/i;

/** True for bare page-number lines: "3", "Page 3", "Page 3 of 10", "3 / 10", "- 3 -", "iv". */
export function isPageNumberText(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 24) return false;
  return PAGE_NUMBER_RE.test(t) || ROMAN_PAGE_RE.test(t);
}

/** Text normalised for repetition matching: case-folded, digits -> '#', whitespace collapsed. */
export function furnitureKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/\b(?=[ivxlc])(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/, '#') // trailing roman page numbers
    .replace(/\s+/g, ' ')
    .trim();
}

type Edge = 'top' | 'bottom';

interface Candidate {
  pageIndex: number;
  lineIndex: number;
  /** 1-based page number. */
  page: number;
  edge: Edge;
  y: number;
  numbers: number[];
}

/**
 * Keeps the candidates whose varying numbers track the page number (value - page is the same on
 * most pages). Numbers that are equal on every page (years, ids, "of 10") are fine.
 */
function trackingPages(list: readonly Candidate[]): readonly Candidate[] {
  const len = list[0]?.numbers.length ?? 0;
  if (list.some((c) => c.numbers.length !== len)) return list;
  let kept = list;
  for (let k = 0; k < len; k += 1) {
    const value = (c: Candidate) => c.numbers[k] ?? 0;
    const first = list[0];
    if (!first || list.every((c) => value(c) === value(first))) continue;
    const counts = new Map<number, number>();
    for (const c of list) counts.set(value(c) - c.page, (counts.get(value(c) - c.page) ?? 0) + 1);
    let mode = 0;
    let best = -1;
    for (const [offset, count] of counts) {
      if (count > best) {
        best = count;
        mode = offset;
      }
    }
    kept = kept.filter((c) => value(c) - c.page === mode);
  }
  return kept;
}

function edgeOf(line: Line, page: PageLines, rank: { fromTop: number; fromBottom: number }): Edge | null {
  if (rank.fromTop < MAX_CANDIDATES_PER_EDGE && line.y <= page.height * BAND + line.size) return 'top';
  if (rank.fromBottom < MAX_CANDIDATES_PER_EDGE && line.y >= page.height * (1 - BAND)) return 'bottom';
  return null;
}

/**
 * A repeated table header at the top of every page (or a repeated row at the bottom) lines up with the
 * row next to it; running headers and footers do not. Such lines are content and are never removed.
 */
function alignsWithNeighbour(line: Line, neighbour: Line | undefined): boolean {
  if (!neighbour || line.segments.length < 2 || neighbour.segments.length < 2) return false;
  // Running headers sit a margin away from the body; table rows are stacked closely.
  if (Math.abs(neighbour.y - line.y) > 2.5 * Math.max(line.size, neighbour.size)) return false;
  let aligned = 0;
  for (const s of line.segments) {
    if (neighbour.segments.some((t) => Math.abs(t.x0 - s.x0) <= 2 || Math.abs(t.x1 - s.x1) <= 2)) aligned += 1;
  }
  return aligned >= 2;
}

export interface FurnitureResult {
  pages: PageLines[];
  /** Number of lines removed (headers, footers, page numbers). */
  removedLines: number;
}

/** Removes running headers/footers and page numbers. Returns new page objects; input is not mutated. */
export function removePageFurniture(pages: readonly PageLines[]): FurnitureResult {
  const remove = pages.map(() => new Set<number>());
  const trimmed = new Map<string, Line>(); // "page:line" -> line with page-number segments removed
  const groups = new Map<string, Candidate[]>();

  pages.forEach((page, pageIndex) => {
    const n = page.lines.length;
    page.lines.forEach((line, lineIndex) => {
      const edge = edgeOf(line, page, { fromTop: lineIndex, fromBottom: n - 1 - lineIndex });
      if (!edge) return;
      if (isPageNumberText(line.text)) {
        remove[pageIndex]?.add(lineIndex);
        return;
      }
      // "Acme Corp — Policy          Page 3 of 9": drop the page-number segment, keep the rest.
      if (line.segments.length > 1) {
        const kept = line.segments.filter((s) => !isPageNumberText(s.text));
        if (kept.length && kept.length < line.segments.length) {
          trimmed.set(`${pageIndex}:${lineIndex}`, makeLine(kept));
        }
      }
      if (alignsWithNeighbour(line, page.lines[lineIndex - 1]) || alignsWithNeighbour(line, page.lines[lineIndex + 1])) {
        return;
      }
      const key = `${edge}|${furnitureKey(line.text)}`;
      const list = groups.get(key) ?? [];
      const numbers = (line.text.match(/\d+/g) ?? []).map(Number);
      list.push({ pageIndex, lineIndex, page: page.page, edge, y: line.y, numbers });
      groups.set(key, list);
    });
  });

  // Pages without any text (scans) do not count towards the 50% rule.
  const textPages = pages.filter((p) => p.lines.length > 0).length;
  const minPages = Math.max(3, Math.ceil(textPages * 0.5));
  if (textPages >= 3) {
    for (const list of groups.values()) {
      if (new Set(list.map((c) => c.pageIndex)).size < minPages) continue;
      const ys = list.map((c) => c.y).sort((a, b) => a - b);
      const medianY = ys[Math.floor(ys.length / 2)] ?? 0;
      const near = trackingPages(
        list.filter((c) => {
          const h = pages[c.pageIndex]?.height ?? 792;
          return Math.abs(c.y - medianY) <= Math.max(0.03 * h, 12);
        }),
      );
      if (new Set(near.map((c) => c.pageIndex)).size < minPages) continue;
      for (const c of near) remove[c.pageIndex]?.add(c.lineIndex);
    }
  }

  let removedLines = 0;
  const out = pages.map((page, pageIndex) => {
    const drop = remove[pageIndex] ?? new Set<number>();
    removedLines += drop.size;
    const lines: Line[] = [];
    page.lines.forEach((line, lineIndex) => {
      if (drop.has(lineIndex)) return;
      lines.push(trimmed.get(`${pageIndex}:${lineIndex}`) ?? line);
    });
    return { ...page, lines };
  });
  return { pages: out, removedLines };
}
