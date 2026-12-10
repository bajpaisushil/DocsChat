import { describe, expect, it } from 'vitest';
import { chunkDocument, renderMarkdownTable } from '../../../../src/ingest/chunker.js';
import type { ChunkOptions } from '../../../../src/ingest/types.js';
import { doc, heading, nth, paragraph, range, table, tableParts } from '../builders.js';

/* Table chunking (docs/SPEC.md §2.5): tables are their own chunks, rows are never split, and the
 * "Table: …" line and the header row are repeated in every chunk of a long table. */

const OPTS = { docTitle: 'Handbook' };
const TARGET = 380;
const MAX = 600;
const TINY = 60;

const PRICE_HEADER = ['SKU', 'Product', 'Price'];
const priceRows = (count: number): string[][] =>
  range(1, count).map((n) => [`SKU-${String(n).padStart(4, '0')}`, `Widget model ${n}`, `$${n * 3}.00`]);
const rowLine = (cells: string[]): string => `| ${cells.join(' | ')} |`;

describe('renderMarkdownTable', () => {
  it('renders a GitHub-flavoured markdown table', () => {
    expect(renderMarkdownTable(['Fee', 'Amount'], [['Late fee', '5%']])).toBe(
      '| Fee | Amount |\n| --- | --- |\n| Late fee | 5% |',
    );
  });

  it('names the columns when there is no header and pads short rows', () => {
    expect(renderMarkdownTable(null, [['a', 'b', 'c'], ['1']])).toBe(
      '| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n| a | b | c |\n| 1 |  |  |',
    );
    expect(renderMarkdownTable(null, [])).toBe('');
  });
});

describe('chunkDocument: tables', () => {
  it('makes a table its own markdown chunk with a "Table: … (rows a–b of n)" line', () => {
    const content =
      'Table: Table 1: Fees (rows 1–2 of 2)\n\n| Fee | Amount |\n| --- | --- |\n| Late fee | 5% |\n| Key replacement | $50 |';
    const chunks = chunkDocument(
      doc([
        heading(1, 'Lease'),
        heading(2, 'Charges'),
        table(['Fee', 'Amount'], [['Late fee', '5%'], ['Key replacement', '$50']], { caption: 'Table 1: Fees', page: 4 }),
      ]),
      OPTS,
    );
    expect(chunks).toEqual([
      {
        index: 0,
        kind: 'table',
        sectionPath: 'Lease > Charges',
        pageStart: 4,
        pageEnd: 4,
        content,
        embedText: `Document: Handbook\nSection: Lease > Charges\n\n${content}`,
        tokenCount: Math.ceil(content.length / 4),
        flags: {},
      },
    ]);
  });

  it('names a table without a caption after its section', () => {
    const rows = [['Late fee', '5%'], ['Key replacement', '$50']];
    const inSection = chunkDocument(doc([heading(1, 'Lease'), heading(2, 'Charges'), table(['Fee', 'Amount'], rows)]), OPTS);
    expect(tableParts(nth(inSection, 0)).label).toBe('Table: Charges (rows 1–2 of 2)');
    const alone = chunkDocument(doc([table(['Fee', 'Amount'], rows)]), OPTS);
    expect(tableParts(nth(alone, 0)).label).toBe('Table (rows 1–2 of 2)');
    expect(nth(alone, 0).sectionPath).toBe('');
  });

  it('keeps the text of a heading nested more than three deep whose only content is a table', () => {
    const chunks = chunkDocument(
      doc([
        heading(1, 'Alpha'),
        heading(2, 'Bravo'),
        heading(3, 'Charlie'),
        heading(4, 'Delta rates'),
        table(['Fee', 'Amount'], [['Late fee', '5%']], { caption: 'Table 1: Fees' }),
        heading(4, 'Echo rates'),
        heading(5, 'Foxtrot'),
        table(['Fee', 'Amount'], [['Key replacement', '$50']]),
      ]),
      OPTS,
    );
    const tables = chunks.filter((chunk) => chunk.kind === 'table');
    expect(tables.map((chunk) => chunk.sectionPath)).toEqual(['Alpha > Bravo > Charlie', 'Alpha > Bravo > Charlie']);
    expect(tableParts(nth(tables, 0)).label.startsWith('Table: Table 1: Fees (')).toBe(true);
    expect(tableParts(nth(tables, 1)).label.startsWith('Table: Foxtrot (')).toBe(true);
    // The path has room for three levels and the label for one name. The other headings are not
    // lost: each one is in the text, before its table.
    const text = chunks.map((chunk) => chunk.content).join('\n\n');
    expect(text.indexOf('Delta rates')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('Delta rates')).toBeLessThan(text.indexOf('Table: Table 1: Fees'));
    expect(text.indexOf('Echo rates')).toBeGreaterThan(text.indexOf('Table: Table 1: Fees'));
    expect(text.indexOf('Echo rates')).toBeLessThan(text.indexOf('Table: Foxtrot'));
    // A heading the table already carries as its name is not written a second time.
    expect(text.split('Foxtrot')).toHaveLength(2);
  });

  it('keeps tables apart from the prose around them, in reading order', () => {
    const chunks = chunkDocument(
      doc([
        heading(1, 'Charges'),
        paragraph('The fees below apply to every tenancy.'),
        table(['Fee', 'Amount'], [['Late fee', '5%']]),
        paragraph('Fees are reviewed every January.'),
      ]),
      OPTS,
    );
    expect(chunks.map((chunk) => [chunk.index, chunk.kind, chunk.sectionPath])).toEqual([
      [0, 'text', 'Charges'],
      [1, 'table', 'Charges'],
      [2, 'text', 'Charges'],
    ]);
    expect(nth(chunks, 0).content).toBe('The fees below apply to every tenancy.');
    expect(nth(chunks, 1).content).not.toMatch(/apply to every tenancy|reviewed every January/);
    expect(nth(chunks, 2).content).toBe('Fees are reviewed every January.');
  });

  it.each<[string, Omit<ChunkOptions, 'docTitle'>, number]>([
    ['the default budget', {}, MAX],
    ['a small budget', { targetTokens: 60, maxTokens: 90 }, 90],
  ])('splits a long table by rows with %s: no row is cut, the label and header are in every chunk', (_name, limits, max) => {
    const rows = priceRows(200);
    const chunks = chunkDocument(
      doc([
        heading(1, 'Pricing'),
        heading(2, 'Fees'),
        table(PRICE_HEADER, rows, { caption: 'Table 3: Fee schedule', page: 4, pageEnd: 9 }),
      ]),
      { ...OPTS, ...limits },
    );
    expect(chunks.length).toBeGreaterThan(3);
    const body: string[] = [];
    let next = 1;
    for (const chunk of chunks) {
      expect(chunk.kind).toBe('table');
      expect(chunk.sectionPath).toBe('Pricing > Fees');
      expect([chunk.pageStart, chunk.pageEnd]).toEqual([4, 9]);
      expect(chunk.tokenCount).toBeLessThanOrEqual(max);
      const parts = tableParts(chunk);
      const rowRange = /^Table: Table 3: Fee schedule \(rows (\d+)–(\d+) of 200\)$/.exec(parts.label);
      expect(rowRange, parts.label).not.toBeNull();
      const [from, to] = [Number(rowRange?.[1]), Number(rowRange?.[2])];
      // Each chunk continues where the previous one stopped and says which rows it holds.
      expect(from).toBe(next);
      expect(parts.body).toHaveLength(to - from + 1);
      expect(parts.header).toBe('| SKU | Product | Price |');
      expect(parts.separator).toBe('| --- | --- | --- |');
      body.push(...parts.body);
      next = to + 1;
    }
    expect(next).toBe(201);
    // Every row is in exactly one chunk, whole and in order.
    expect(body).toEqual(rows.map(rowLine));
  });

  it('does not leave a few leftover rows in a chunk of their own', () => {
    // 35 of these rows fill a chunk; three more still fit under the hard maximum.
    const chunks = chunkDocument(doc([table(PRICE_HEADER, priceRows(38), { caption: 'Table 3: Fee schedule' })]), OPTS);
    expect(chunks).toHaveLength(1);
    expect(tableParts(nth(chunks, 0)).label).toBe('Table: Table 3: Fee schedule (rows 1–38 of 38)');
    expect(nth(chunks, 0).tokenCount).toBeGreaterThan(TARGET);
    expect(nth(chunks, 0).tokenCount).toBeLessThanOrEqual(MAX);

    for (const count of range(30, 90)) {
      const rows = priceRows(count);
      const parts = chunkDocument(doc([table(PRICE_HEADER, rows)]), OPTS);
      if (parts.length > 1) expect(nth(parts, -1).tokenCount, `${count} rows`).toBeGreaterThanOrEqual(TINY);
      expect(parts.flatMap((chunk) => tableParts(chunk).body), `${count} rows`).toEqual(rows.map(rowLine));
    }
  });

  it('keeps every cell on one line and escapes pipes and backslashes', () => {
    const chunks = chunkDocument(
      doc([table(['Key', 'Value'], [['a|b', 'C:\\temp'], ['multi\nline  cell', ''], ['short row']])]),
      OPTS,
    );
    expect(tableParts(nth(chunks, 0)).body).toEqual(['| a\\|b | C:\\\\temp |', '| multi line cell |  |', '| short row |  |']);
  });

  it('names the columns of a table without a header row', () => {
    const chunks = chunkDocument(doc([table(null, [['a', 'b', 'c'], ['1', '2', '3']])]), OPTS);
    expect(chunks.map((chunk) => chunk.content)).toEqual([
      'Table (rows 1–2 of 2)\n\n| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n| a | b | c |\n| 1 | 2 | 3 |',
    ]);
  });

  it('keeps the header of a table that has no rows', () => {
    const chunks = chunkDocument(doc([table(['Name', 'Role'], [], { caption: 'Signatories' })]), OPTS);
    expect(chunks).toHaveLength(1);
    expect(nth(chunks, 0).kind).toBe('table');
    expect(nth(chunks, 0).content).toContain('Signatories');
    expect(nth(chunks, 0).content).toContain('| Name | Role |');
  });

  it('ignores a table with no cells at all', () => {
    expect(chunkDocument(doc([table(null, []), table(['', ''], [['', ''], [' ', '\n']])]), OPTS)).toEqual([]);
  });

  it('uses the page range of the table for each of its chunks', () => {
    const onOnePage = chunkDocument(doc([table(PRICE_HEADER, priceRows(3), { page: 7 })]), OPTS);
    expect(onOnePage.map((chunk) => [chunk.pageStart, chunk.pageEnd])).toEqual([[7, 7]]);
    const noPages = chunkDocument(doc([table(PRICE_HEADER, priceRows(3))]), OPTS);
    expect(noPages.map((chunk) => [chunk.pageStart, chunk.pageEnd])).toEqual([[null, null]]);
  });

  it('flags every chunk of a table that came from OCR', () => {
    const chunks = chunkDocument(
      doc([table(PRICE_HEADER, priceRows(80), { ocr: true }), table(PRICE_HEADER, priceRows(2))]),
      OPTS,
    );
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.map((chunk) => chunk.flags)).toEqual([...chunks.slice(0, -1).map(() => ({ ocr: true })), {}]);
  });

  it('splits a row only when it cannot fit a chunk by itself, and keeps all of its text', () => {
    const words = range(1, 900).map((n) => `note${n}`);
    const chunks = chunkDocument(
      doc([table(['Id', 'Notes'], [['R1', 'short'], ['R2', words.join(' ')], ['R3', 'end']], { caption: 'Notes' })]),
      OPTS,
    );
    const body: string[] = [];
    for (const chunk of chunks) {
      expect(chunk.kind).toBe('table');
      expect(chunk.tokenCount).toBeLessThanOrEqual(MAX);
      const parts = tableParts(chunk);
      expect(parts.label.startsWith('Table: Notes (')).toBe(true);
      expect(parts.header).toBe('| Id | Notes |');
      body.push(...parts.body);
    }
    // The rows around it stay whole.
    expect(nth(body, 0)).toBe('| R1 | short |');
    expect(nth(body, -1)).toBe('| R3 | end |');
    // The long cell continues over several chunks. Every part names its row and says which part it is.
    const long = body.slice(1, -1);
    expect(long.length).toBeGreaterThan(1);
    for (const line of long) expect(line.startsWith('| R2 | ')).toBe(true);
    expect(long.map((line) => line.slice('| R2 | '.length, -' |'.length)).join(' ')).toBe(words.join(' '));
    const labels = chunks.map((chunk) => tableParts(chunk).label).filter((label) => label.includes('row 2 of 3'));
    expect(labels).toEqual(long.map((_, i) => `Table: Notes (row 2 of 3, part ${i + 1} of ${long.length})`));
  });

  it('splits a very wide table by columns and repeats the first column', () => {
    const header = ['Region', ...range(2, 60).map((c) => `Metric number ${c}`)];
    const rows = range(1, 5).map((r) => [`Region ${r}`, ...range(2, 60).map((c) => `r${r}c${c}`)]);
    const chunks = chunkDocument(doc([table(header, rows, { caption: 'Regional metrics' })]), OPTS);
    // Chunks with the same header row hold the same set of columns.
    const rowsByColumnSet = new Map<string, string[]>();
    for (const chunk of chunks) {
      expect(chunk.kind).toBe('table');
      expect(chunk.tokenCount).toBeLessThanOrEqual(MAX);
      const parts = tableParts(chunk);
      expect(parts.label.startsWith('Table: Regional metrics (')).toBe(true);
      expect(parts.header.startsWith('| Region | ')).toBe(true);
      const leading = parts.body.map((line) => line.split(' | ')[0] ?? '');
      rowsByColumnSet.set(parts.header, [...(rowsByColumnSet.get(parts.header) ?? []), ...leading]);
    }
    expect(rowsByColumnSet.size).toBeGreaterThan(1);
    // Every set of columns has all five rows, each led by the cell that identifies it.
    for (const leading of rowsByColumnSet.values()) expect(leading).toEqual(rows.map((row) => `| ${nth(row, 0)}`));
    // Every column is in one of the sets, and every other cell is in exactly one chunk.
    const text = chunks.map((chunk) => chunk.content).join('\n');
    const headers = [...rowsByColumnSet.keys()].join('\n');
    for (const name of header.slice(1)) expect(headers.split(`| ${name} |`), name).toHaveLength(2);
    for (const cell of rows.flatMap((row) => row.slice(1))) expect(text.split(`| ${cell} |`), cell).toHaveLength(2);
  });
});
