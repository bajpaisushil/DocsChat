import type {
  ChunkDraft,
  HeadingBlock,
  ListBlock,
  ParagraphBlock,
  ParsedBlock,
  ParsedDocument,
  TableBlock,
} from '../../../src/ingest/types.js';

/* Builders for parsed documents and stored chunks, shared by the chunker and overview tests. */

/** A parsed document made of these blocks (the chunker reads nothing else). */
export function doc(blocks: ParsedBlock[]): ParsedDocument {
  return {
    title: null,
    pageCount: null,
    blocks,
    warnings: [],
    stats: { tables: 0, ocrPages: [], unreadablePages: [], chars: 0 },
  };
}

export function heading(level: number, text: string, page: number | null = null): HeadingBlock {
  return { type: 'heading', level, text, page };
}

export function paragraph(text: string, extra: { page?: number | null; ocr?: boolean } = {}): ParagraphBlock {
  return { type: 'paragraph', text, page: extra.page ?? null, ...(extra.ocr ? { ocr: true } : {}) };
}

export function list(
  items: string[],
  extra: { ordered?: boolean; page?: number | null; ocr?: boolean } = {},
): ListBlock {
  return {
    type: 'list',
    ordered: extra.ordered ?? false,
    items,
    page: extra.page ?? null,
    ...(extra.ocr ? { ocr: true } : {}),
  };
}

export function table(
  header: string[] | null,
  rows: string[][],
  extra: { caption?: string; page?: number | null; pageEnd?: number | null; ocr?: boolean } = {},
): TableBlock {
  const { page = null, ...rest } = extra;
  return { type: 'table', header, rows, page, ...rest };
}

/** A stored chunk with plain defaults, for modules that read chunks. */
export function draft(content: string, overrides: Partial<ChunkDraft> = {}): ChunkDraft {
  return {
    index: 0,
    kind: 'text',
    sectionPath: '',
    pageStart: null,
    pageEnd: null,
    content,
    embedText: content,
    tokenCount: Math.ceil(content.length / 4),
    flags: {},
    ...overrides,
  };
}

/** The integers from..to, both included. */
export function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
}

/** items[i] (negative i counts from the end); fails the test when there is no such item. */
export function nth<T>(items: readonly T[], i: number): T {
  const item = items.at(i);
  if (item === undefined) throw new Error(`expected an item at position ${i}, found ${items.length} item(s)`);
  return item;
}

/** The parts of a table chunk: its "Table: …" line, the header and separator rows, and the body rows. */
export function tableParts(chunk: ChunkDraft): { label: string; header: string; separator: string; body: string[] } {
  const [label = '', blank = '?', header = '', separator = '', ...body] = chunk.content.split('\n');
  if (blank !== '') throw new Error(`expected a blank line after the table label, found ${JSON.stringify(blank)}`);
  return { label, header, separator, body };
}
