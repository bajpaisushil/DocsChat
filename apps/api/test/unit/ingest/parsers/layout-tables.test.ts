import { describe, expect, it } from 'vitest';
import { appendContinuation, looksLikeHeader, segmentFlow, type FlowPart, type TableDraft } from '../../../../src/ingest/layout/tables.js';
import { makeLine } from '../../../../src/ingest/layout/lines.js';
import type { Line } from '../../../../src/ingest/layout/types.js';
import { line, seg } from './helpers.js';

const CTX = { bodySize: 10 };

/** A table row: [x, text] cells; right-aligned cells are given as [-xRight, text]. */
function row(y: number, cells: Array<[number, string]>, font = 'F1'): Line {
  return makeLine(
    cells.map(([x, text]) => {
      if (x >= 0) return seg(text, x, y, { font });
      const width = text.length * 5;
      return seg(text, -x - width, y, { font });
    }),
  );
}

function tablesOf(parts: FlowPart[]): TableDraft[] {
  return parts.flatMap((p) => (p.kind === 'table' ? [p.table] : []));
}

function kinds(parts: FlowPart[]): string[] {
  return parts.map((p) => p.kind);
}

describe('segmentFlow', () => {
  it('finds a table with a bold header and right-aligned numbers between paragraphs', () => {
    const lines = [
      line(60, [[72, 'The quarterly figures for each region are listed below for reference.']]),
      row(100, [[72, 'Region'], [250, 'Manager'], [-500, 'Revenue']], 'F2'),
      row(116, [[72, 'North'], [250, 'Dana Whitfield'], [-500, '$1,250,000']]),
      row(132, [[72, 'South'], [250, 'Luis Ortega'], [-500, '$980,500']]),
      row(148, [[72, 'East'], [250, 'Mei Chen'], [-500, '$75,000']]),
      line(190, [[72, 'All amounts are in US dollars and exclude sales tax.']]),
    ];
    const { parts, continuation } = segmentFlow(lines, CTX);
    expect(continuation).toBeNull();
    expect(kinds(parts)).toEqual(['text', 'table', 'text']);
    const [table] = tablesOf(parts);
    expect(table?.header).toEqual(['Region', 'Manager', 'Revenue']);
    expect(table?.rows).toEqual([
      ['North', 'Dana Whitfield', '$1,250,000'],
      ['South', 'Luis Ortega', '$980,500'],
      ['East', 'Mei Chen', '$75,000'],
    ]);
    expect(table?.columns).toHaveLength(3);
  });

  it('joins a wrapped cell into its row', () => {
    const lines = [
      row(100, [[72, 'Category'], [200, 'Limit'], [300, 'Notes']], 'F2'),
      row(120, [[72, 'Meals'], [200, '$75 per day'], [300, 'Covers breakfast, lunch,']]),
      row(132, [[300, 'dinner and tips.']]),
      row(152, [[72, 'Hotel'], [200, '$200 per night'], [300, 'Standard room only.']]),
      row(172, [[72, 'Taxi'], [200, '$50 per trip'], [300, 'Shared rides are']]),
      row(184, [[300, 'encouraged.']]),
    ];
    const [table] = tablesOf(segmentFlow(lines, CTX).parts);
    expect(table?.header).toEqual(['Category', 'Limit', 'Notes']);
    expect(table?.rows).toEqual([
      ['Meals', '$75 per day', 'Covers breakfast, lunch, dinner and tips.'],
      ['Hotel', '$200 per night', 'Standard room only.'],
      ['Taxi', '$50 per trip', 'Shared rides are encouraged.'],
    ]);
  });

  it('does not turn prose or a single two-part line into a table', () => {
    const prose = [
      line(100, [[72, 'This is an ordinary paragraph of text that wraps over']]),
      line(114, [[72, 'several lines without any column structure at all, so']]),
      line(128, [[72, 'it must stay a paragraph.']]),
      line(160, [[72, 'Signed: Dana Whitfield'], [400, 'Date: March 3, 2026']]),
      line(200, [[72, 'More prose follows the signature line here.']]),
    ];
    const { parts } = segmentFlow(prose, CTX);
    expect(tablesOf(parts)).toHaveLength(0);
    expect(parts.flatMap((p) => (p.kind === 'text' ? p.lines : []))).toHaveLength(5);
  });

  it('takes a "Table N:" caption from the line above', () => {
    const lines = [
      line(80, [[72, 'Table 2: Fee schedule']]),
      row(100, [[72, 'Service'], [-400, 'Fee']], 'F2'),
      row(116, [[72, 'Setup'], [-400, '$100']]),
      row(132, [[72, 'Monthly support'], [-400, '$25']]),
    ];
    const [table] = tablesOf(segmentFlow(lines, CTX).parts);
    expect(table?.caption).toBe('Table 2: Fee schedule');
    expect(table?.rows).toEqual([
      ['Setup', '$100'],
      ['Monthly support', '$25'],
    ]);
  });

  it('continues a table from the previous page and drops a repeated header', () => {
    const first = segmentFlow(
      [
        row(600, [[72, 'Item'], [250, 'Owner'], [-500, 'Cost']], 'F2'),
        row(616, [[72, 'Laptops'], [250, 'IT'], [-500, '$12,000']]),
        row(632, [[72, 'Desks'], [250, 'Facilities'], [-500, '$4,500']]),
      ],
      CTX,
    );
    const [table] = tablesOf(first.parts);
    expect(table).toBeDefined();
    if (!table) return;

    const next = segmentFlow(
      [
        row(80, [[72, 'Item'], [250, 'Owner'], [-500, 'Cost']], 'F2'),
        row(96, [[72, 'Chairs'], [250, 'Facilities'], [-500, '$3,200']]),
        row(112, [[72, 'Software'], [250, 'IT'], [-500, '$8,000']]),
        line(160, [[72, 'The budget is reviewed every quarter by the finance team.']]),
      ],
      CTX,
      table.columns,
    );
    expect(next.continuation?.rows).toHaveLength(3);
    expect(kinds(next.parts)).toEqual(['text']);
    const merged = { header: table.header, rows: [...table.rows] };
    expect(appendContinuation(merged, next.continuation?.rows ?? [])).toBe(2);
    expect(merged.rows.map((r) => r[0])).toEqual(['Laptops', 'Desks', 'Chairs', 'Software']);
  });

  it('does not continue into text that does not fit the columns', () => {
    const cols = [
      { x0: 72, x1: 140 },
      { x0: 250, x1: 320 },
      { x0: 450, x1: 500 },
    ];
    const { continuation, parts } = segmentFlow(
      [line(80, [[72, 'A new section starts with ordinary text that spans the whole width of the page.']])],
      CTX,
      cols,
    );
    expect(continuation).toBeNull();
    expect(kinds(parts)).toEqual(['text']);
  });
});

describe('looksLikeHeader', () => {
  it('accepts a label row above numbers and rejects data rows', () => {
    expect(
      looksLikeHeader([
        ['Name', 'Amount'],
        ['Tea', '2.50'],
        ['Coffee', '3.10'],
      ]),
    ).toBe(true);
    expect(
      looksLikeHeader([
        ['Tea', '2.50'],
        ['Coffee', '3.10'],
        ['Milk', '1.20'],
      ]),
    ).toBe(false);
  });

  it('uses a font change as strong evidence', () => {
    expect(
      looksLikeHeader(
        [
          ['North', 'Dana'],
          ['South', 'Luis'],
        ],
        ['F2', 'F1'],
      ),
    ).toBe(true);
  });
});

describe('appendContinuation', () => {
  it('pads short rows and skips empty ones', () => {
    const table = { header: ['A', 'B', 'C'], rows: [['1', '2', '3']] };
    expect(appendContinuation(table, [['4', '5'], ['', '', ''], ['7', '8', '9']])).toBe(2);
    expect(table.rows).toEqual([
      ['1', '2', '3'],
      ['4', '5', ''],
      ['7', '8', '9'],
    ]);
  });
});
