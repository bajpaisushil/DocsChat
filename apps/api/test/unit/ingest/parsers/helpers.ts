import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { makeLine } from '../../../../src/ingest/layout/lines.js';
import type { DocStyle, Line, PageLines, Segment } from '../../../../src/ingest/layout/types.js';
import type { ParseOptions, ParsedBlock, ParsedDocument, TableBlock } from '../../../../src/ingest/types.js';

/** Synthetic layout data: a segment of `text` starting at x0 on baseline y (≈0.5 em per character). */
export function seg(text: string, x0: number, y: number, opts: { size?: number; font?: string; width?: number } = {}): Segment {
  const size = opts.size ?? 10;
  return { text, x0, x1: x0 + (opts.width ?? text.length * size * 0.5), y, size, font: opts.font ?? 'F1' };
}

/** A line on baseline y made of [x, text] parts. */
export function line(y: number, parts: Array<[number, string]>, opts: { size?: number; font?: string } = {}): Line {
  return makeLine(parts.map(([x, text]) => seg(text, x, y, opts)));
}

export function page(n: number, lines: Line[], width = 612, height = 792): PageLines {
  return { page: n, width, height, lines };
}

export const STYLE: DocStyle = {
  bodySize: 10,
  bodyFont: 'F1',
  leading: 14,
  headingSizes: [20, 14, 12],
  hasArticleHeadings: false,
};

export const FIXTURES = fileURLToPath(new URL('../../../fixtures/', import.meta.url));

export function fixture(name: string): Buffer {
  return readFileSync(`${FIXTURES}${name}`);
}

export function opts(filename: string, extra: Partial<ParseOptions> = {}): ParseOptions {
  return { filename, ocr: { enabled: false, maxPages: 5 }, ...extra };
}

/** All text of a document in reading order (tables as pipe-joined rows). */
export function allText(doc: ParsedDocument): string {
  return doc.blocks.map(blockString).join('\n');
}

export function blockString(b: ParsedBlock): string {
  switch (b.type) {
    case 'heading':
    case 'paragraph':
      return b.text;
    case 'list':
      return b.items.join('\n');
    case 'table':
      return [b.header ?? [], ...b.rows].map((r) => r.join(' | ')).join('\n');
  }
}

export function tables(doc: ParsedDocument): TableBlock[] {
  return doc.blocks.filter((b): b is TableBlock => b.type === 'table');
}
