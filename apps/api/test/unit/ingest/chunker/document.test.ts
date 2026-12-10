import { describe, expect, it } from 'vitest';
import { chunkDocument } from '../../../../src/ingest/chunker.js';
import type { ChunkDraft, ChunkOptions, ParsedBlock } from '../../../../src/ingest/types.js';
import { doc, heading, list, paragraph, table, tableParts } from '../builders.js';

/* Whole documents (docs/SPEC.md §2.5): mixed blocks, chunk order and indices, determinism, and
 * the invariants every chunk has to satisfy whatever the document looks like. */

const TITLE = 'Employee Handbook';

const HANDBOOK: ParsedBlock[] = [
  heading(1, 'Employee Handbook', 1),
  paragraph('This handbook explains how we work at Harbour Homes. It applies to all staff from their first day.', {
    page: 1,
  }),
  heading(2, 'Leave', 1),
  paragraph('Full-time staff receive 25 days of paid leave per year.', { page: 1 }),
  list(['Request leave two weeks ahead', 'Carry over at most five days', 'Unused days expire on 31 March'], {
    ordered: true,
    page: 2,
  }),
  table(['Grade', 'Days'], [['Junior', '25'], ['Senior', '28'], ['Director', '30']], {
    caption: 'Table 1: Leave by grade',
    page: 2,
  }),
  paragraph('Public holidays come on top of these allowances.', { page: 2 }),
  heading(2, 'Expenses', 3),
  paragraph('Claims must be filed within 30 days with receipts attached.', { page: 3 }),
  list(['Travel', 'Meals', 'Training'], { page: 3 }),
];

/** What must hold for every chunk of every document. */
function expectChunkInvariants(chunks: ChunkDraft[], docTitle: string, maxTokens: number): void {
  chunks.forEach((chunk, i) => {
    expect(chunk.index).toBe(i);
    expect(chunk.content).not.toBe('');
    expect(chunk.content.trim()).toBe(chunk.content);
    expect(chunk.tokenCount).toBe(Math.ceil(chunk.content.length / 4));
    expect(chunk.tokenCount).toBeLessThanOrEqual(maxTokens);
    expect(chunk.embedText).toBe(`Document: ${docTitle}\nSection: ${chunk.sectionPath}\n\n${chunk.content}`);
    const levels = chunk.sectionPath === '' ? [] : chunk.sectionPath.split(' > ');
    expect(levels.length).toBeLessThanOrEqual(3);
    for (const level of levels) expect(level.length).toBeLessThanOrEqual(80);
    expect(chunk.pageStart === null).toBe(chunk.pageEnd === null);
    if (chunk.pageStart !== null && chunk.pageEnd !== null) expect(chunk.pageStart).toBeLessThanOrEqual(chunk.pageEnd);
    expect(Object.keys(chunk.flags).filter((key) => key !== 'ocr')).toEqual([]);
  });
}

describe('chunkDocument: a document with mixed blocks', () => {
  it('turns headings, paragraphs, lists and tables into chunks in reading order', () => {
    const chunks = chunkDocument(doc(HANDBOOK), { docTitle: TITLE });
    expect(chunks.map((chunk) => [chunk.index, chunk.kind, chunk.sectionPath, chunk.pageStart, chunk.pageEnd])).toEqual([
      [0, 'text', 'Employee Handbook', 1, 1],
      [1, 'text', 'Employee Handbook > Leave', 1, 2],
      [2, 'table', 'Employee Handbook > Leave', 2, 2],
      [3, 'text', 'Employee Handbook > Leave', 2, 2],
      [4, 'text', 'Employee Handbook > Expenses', 3, 3],
    ]);
    expect(chunks.map((chunk) => chunk.content)).toEqual([
      'This handbook explains how we work at Harbour Homes. It applies to all staff from their first day.',
      'Full-time staff receive 25 days of paid leave per year.\n\n1. Request leave two weeks ahead\n2. Carry over at most five days\n3. Unused days expire on 31 March',
      'Table: Table 1: Leave by grade (rows 1–3 of 3)\n\n| Grade | Days |\n| --- | --- |\n| Junior | 25 |\n| Senior | 28 |\n| Director | 30 |',
      'Public holidays come on top of these allowances.',
      'Claims must be filed within 30 days with receipts attached.\n\n- Travel\n- Meals\n- Training',
    ]);
    expectChunkInvariants(chunks, TITLE, 600);
  });

  it('is deterministic and leaves its input alone', () => {
    const document = doc(HANDBOOK);
    const before = structuredClone(document);
    const first = chunkDocument(document, { docTitle: TITLE });
    const second = chunkDocument(document, { docTitle: TITLE });
    expect(second).toEqual(first);
    expect(chunkDocument(structuredClone(document), { docTitle: TITLE })).toEqual(first);
    expect(document).toEqual(before);
  });

  it('uses the title it is given for the embedding text only', () => {
    const first = chunkDocument(doc(HANDBOOK), { docTitle: 'handbook-v1.pdf' });
    const second = chunkDocument(doc(HANDBOOK), { docTitle: 'Staff rules' });
    expect(second.map((chunk) => chunk.content)).toEqual(first.map((chunk) => chunk.content));
    expect(second.map((chunk) => chunk.sectionPath)).toEqual(first.map((chunk) => chunk.sectionPath));
    for (const chunk of second) expect(chunk.embedText.startsWith('Document: Staff rules\nSection: ')).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Generated documents: the same pseudo-random documents on every run
 * ---------------------------------------------------------------------------------------------- */

/** mulberry32: a small seeded generator, so a failing seed can be replayed. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface GeneratedDocument {
  blocks: ParsedBlock[];
  /** A unique marker for every heading, sentence, list item, caption and cell, in reading order. */
  markers: string[];
  /** Every table body row as it has to appear in a chunk. */
  rowLines: string[];
}

function generateDocument(seed: number): GeneratedDocument {
  const random = seededRandom(seed);
  const int = (min: number, max: number): number => min + Math.floor(random() * (max - min + 1));
  const markers: string[] = [];
  const marker = (prefix: string): string => {
    const text = `${prefix}${String(markers.length + 1).padStart(5, '0')}`;
    markers.push(text);
    return text;
  };
  const blocks: ParsedBlock[] = [];
  const rowLines: string[] = [];
  let page = 1;
  const blockCount = int(6, 36);
  for (let i = 0; i < blockCount; i++) {
    if (random() < 0.15) page += 1;
    const kind = random();
    if (kind < 0.25) {
      // Up to six levels: more than the section path can hold, so some headings must show in the text.
      blocks.push(heading(int(1, 6), `Section ${marker('h')} about topic ${int(1, 99)}`, page));
    } else if (kind < 0.65) {
      const text = Array.from({ length: int(1, 14) }, () => `Fact ${marker('f')} states that the fee is ${int(10, 9999)} dollars.`);
      blocks.push(paragraph(text.join(' '), { page, ocr: random() < 0.1 }));
    } else if (kind < 0.8) {
      const items = Array.from({ length: int(1, 12) }, () => `entry ${marker('e')} of the checklist`);
      blocks.push(list(items, { ordered: random() < 0.5, page }));
    } else {
      const width = int(2, 5);
      const caption = random() < 0.5 ? `Schedule ${marker('k')}` : undefined;
      const header = random() < 0.8 ? Array.from({ length: width }, () => marker('col')) : null;
      const rows = Array.from({ length: int(header ? 0 : 1, 70) }, () => Array.from({ length: width }, () => marker('c')));
      for (const row of rows) rowLines.push(`| ${row.join(' | ')} |`);
      blocks.push(table(header, rows, { page, pageEnd: page + int(0, 2), ...(caption ? { caption } : {}) }));
    }
  }
  return { blocks, markers, rowLines };
}

/** marker → index of the first chunk that shows it (in its text or its section path). */
function firstAppearances(chunks: ChunkDraft[]): Map<string, number> {
  const first = new Map<string, number>();
  chunks.forEach((chunk, i) => {
    for (const [found] of `${chunk.sectionPath}\n${chunk.content}`.matchAll(/(?:col|[a-z])\d{5}/g)) {
      if (!first.has(found)) first.set(found, i);
    }
  });
  return first;
}

describe.each<[string, Omit<ChunkOptions, 'docTitle'>, number]>([
  ['the default limits', {}, 600],
  ['small limits', { targetTokens: 90, maxTokens: 140, overlapTokens: 15 }, 140],
])('chunkDocument: generated documents with %s', (_name, limits, maxTokens) => {
  const seeds = Array.from({ length: 24 }, (_, i) => i + 1);

  it('keeps every chunk within the budget and well-formed', () => {
    for (const seed of seeds) {
      const chunks = chunkDocument(doc(generateDocument(seed).blocks), { docTitle: `Doc ${seed}`, ...limits });
      expectChunkInvariants(chunks, `Doc ${seed}`, maxTokens);
    }
  });

  it('loses nothing and keeps the reading order', () => {
    for (const seed of seeds) {
      const { blocks, markers } = generateDocument(seed);
      const first = firstAppearances(chunkDocument(doc(blocks), { docTitle: `Doc ${seed}`, ...limits }));
      expect(markers.filter((marker) => !first.has(marker)), `seed ${seed}: text missing from every chunk`).toEqual([]);
      // Chunks follow the document: what comes later is never first shown in an earlier chunk.
      const order = markers.map((marker) => first.get(marker) ?? -1);
      expect(order, `seed ${seed}`).toEqual([...order].sort((a, b) => a - b));
    }
  });

  it('never cuts a table row and never repeats one', () => {
    for (const seed of seeds) {
      const { blocks, rowLines } = generateDocument(seed);
      const chunks = chunkDocument(doc(blocks), { docTitle: `Doc ${seed}`, ...limits });
      const body = chunks.filter((chunk) => chunk.kind === 'table').flatMap((chunk) => tableParts(chunk).body);
      expect(body, `seed ${seed}`).toEqual(rowLines);
      for (const chunk of chunks) {
        if (chunk.kind === 'table') expect(chunk.content.startsWith('Table'), `seed ${seed}`).toBe(true);
        else expect(chunk.content, `seed ${seed}`).not.toMatch(/^\| /m);
      }
    }
  });

  it('gives the same chunks every time', () => {
    for (const seed of seeds.slice(0, 6)) {
      const options = { docTitle: `Doc ${seed}`, ...limits };
      expect(chunkDocument(doc(generateDocument(seed).blocks), options)).toEqual(
        chunkDocument(doc(generateDocument(seed).blocks), options),
      );
    }
  });
});
