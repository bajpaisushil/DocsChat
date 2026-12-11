import type { ParsedBlock, TableBlock } from '../types.js';
import { findColumnGutters, splitIntoFlows } from './columns.js';
import { removePageFurniture } from './furniture.js';
import { HEADING_SIZE_RATIO } from './headings.js';
import { textLinesToBlocks } from './paragraphs.js';
import { appendContinuation, segmentFlow, type Column } from './tables.js';
import { endsSentence, joinWrappedLines, parseNumbering, wordCount } from './text.js';
import type { DocStyle, PageLines } from './types.js';

/* ------------------------------------------------------------------------------------------------
 * Pages of positioned lines -> blocks in reading order.
 *   furniture removal -> document typography -> per page: columns -> tables -> headings/paragraphs/lists
 *   -> cross-page joins (table continuation, paragraphs split by a page break).
 * ---------------------------------------------------------------------------------------------- */

const charCount = (s: string) => s.replace(/\s+/g, '').length;

/** Measures body size/font, leading and heading sizes over the whole document. */
export function measureDocStyle(pages: readonly PageLines[]): DocStyle {
  const sizeChars = new Map<number, number>();
  const fontChars = new Map<string, number>();
  for (const page of pages) {
    for (const line of page.lines) {
      for (const seg of line.segments) {
        const n = charCount(seg.text);
        const size = Math.round(seg.size * 2) / 2;
        sizeChars.set(size, (sizeChars.get(size) ?? 0) + n);
        fontChars.set(seg.font, (fontChars.get(seg.font) ?? 0) + n);
      }
    }
  }
  const argmax = <K>(m: Map<K, number>, fallback: K): K => {
    let best = fallback;
    let bestN = -1;
    for (const [k, n] of m) if (n > bestN) [best, bestN] = [k, n];
    return best;
  };
  const bodySize = argmax(sizeChars, 10) || 10;
  const bodyFont = argmax(fontChars, '');

  const deltas: number[] = [];
  for (const page of pages) {
    for (let i = 1; i < page.lines.length; i++) {
      const a = page.lines[i - 1];
      const b = page.lines[i];
      if (!a || !b) continue;
      if (Math.abs(a.size - bodySize) > 0.6 || Math.abs(b.size - bodySize) > 0.6) continue;
      const d = b.y - a.y;
      if (d >= 0.9 * bodySize && d <= 2.2 * bodySize) deltas.push(d);
    }
  }
  deltas.sort((a, b) => a - b);
  const leading = deltas.length ? (deltas[Math.floor(deltas.length * 0.4)] ?? bodySize * 1.2) : bodySize * 1.2;

  const headingSizes = new Set<number>();
  let hasArticleHeadings = false;
  for (const page of pages) {
    for (const line of page.lines) {
      if (line.size >= bodySize * HEADING_SIZE_RATIO && wordCount(line.text) <= 20 && /\p{L}/u.test(line.text)) {
        headingSizes.add(Math.round(line.size * 2) / 2);
      }
      if (!hasArticleHeadings && parseNumbering(line.text)?.kind === 'part' && wordCount(line.text) <= 12) hasArticleHeadings = true;
    }
  }
  return {
    bodySize,
    bodyFont,
    leading,
    headingSizes: [...headingSizes].sort((a, b) => b - a).slice(0, 5),
    hasArticleHeadings,
  };
}

export interface AssembleResult {
  blocks: ParsedBlock[];
  style: DocStyle;
  /** Lines removed as headers / footers / page numbers. */
  furnitureLines: number;
}

function normaliseTable(header: string[] | null, rows: string[][]): { header: string[] | null; rows: string[][] } {
  const width = Math.max(header?.length ?? 0, ...rows.map((r) => r.length));
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => (r[i] ?? '').trim());
  return { header: header ? pad(header) : null, rows: rows.map(pad) };
}

interface OpenTable {
  block: TableBlock;
  columns: Column[];
}

/**
 * Lays out one page, appending to `blocks`. `carry` is the table that ended the previous page;
 * returns the table that ends this page (or null).
 */
function layoutPage(page: PageLines, style: DocStyle, blocks: ParsedBlock[], carry: OpenTable | null): OpenTable | null {
  const gutters = findColumnGutters(page.lines, page.width, style.bodySize);
  const flows = splitIntoFlows(page.lines, gutters);
  let open: OpenTable | null = null;
  let firstTextOnPage = true;
  flows.forEach((flow, flowIndex) => {
    const carryColumns = flowIndex === 0 && carry ? carry.columns : null;
    const { continuation, parts } = segmentFlow(flow.lines, { bodySize: style.bodySize }, carryColumns);
    if (continuation && carry && flowIndex === 0) {
      if (appendContinuation(carry.block, continuation.rows) > 0) carry.block.pageEnd = page.page;
      open = carry;
    }
    for (const part of parts) {
      if (part.kind === 'table') {
        const { header, rows } = normaliseTable(part.table.header, part.table.rows);
        const block: TableBlock = { type: 'table', page: page.page, pageEnd: page.page, header, rows };
        if (part.table.caption) block.caption = part.table.caption;
        blocks.push(block);
        open = { block, columns: part.table.columns };
        firstTextOnPage = false;
        continue;
      }
      const textBlocks = textLinesToBlocks(part.lines, page.page, style);
      if (!textBlocks.length) continue;
      open = null;
      const [head, ...rest] = textBlocks;
      const prev = blocks[blocks.length - 1];
      // A paragraph cut by the page break continues at the top of the next page.
      if (
        firstTextOnPage &&
        head?.type === 'paragraph' &&
        prev?.type === 'paragraph' &&
        prev.page !== null &&
        prev.page < page.page &&
        !endsSentence(prev.text) &&
        (/^\p{Ll}/u.test(head.text) || /\p{L}-$/u.test(prev.text))
      ) {
        prev.text = joinWrappedLines([prev.text, head.text]);
        blocks.push(...rest);
      } else {
        blocks.push(...textBlocks);
      }
      firstTextOnPage = false;
    }
  });
  return open;
}

/** Lays out pages (already split into lines) into blocks. Input pages are not mutated. */
export function assemblePages(input: readonly PageLines[]): AssembleResult {
  const { pages, removedLines } = removePageFurniture(input);
  const style = measureDocStyle(pages);
  const blocks: ParsedBlock[] = [];
  /** The table that ended the previous page (only it may continue on the next page). */
  let open: OpenTable | null = null;
  for (const page of pages) open = layoutPage(page, style, blocks, open);
  return { blocks, style, furnitureLines: removedLines };
}
