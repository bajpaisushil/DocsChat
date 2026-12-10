import { describe, expect, it } from 'vitest';
import { assemblePages, measureDocStyle } from '../../../../src/ingest/layout/assemble.js';
import { makeLine } from '../../../../src/ingest/layout/lines.js';
import type { Line, PageLines } from '../../../../src/ingest/layout/types.js';
import type { ParsedBlock, TableBlock } from '../../../../src/ingest/types.js';
import { line, page, seg } from './helpers.js';

function cells(y: number, parts: Array<[number, string]>, font = 'F1'): Line {
  return makeLine(parts.map(([x, text]) => seg(text, x, y, { font })));
}

function furniture(n: number, total: number): { top: Line; bottom: Line } {
  return {
    top: line(40, [
      [72, 'Northwind · Annual Supplier Review'],
      [470, 'Draft'],
    ]),
    bottom: line(760, [[280, `Page ${n} of ${total}`]]),
  };
}

function body(n: number, total: number, lines: Line[]): PageLines {
  const { top, bottom } = furniture(n, total);
  return page(n, [top, ...lines, bottom]);
}

const prose = (y0: number, texts: string[]) => texts.map((t, i) => line(y0 + i * 14, [[72, t]]));

function texts(blocks: readonly ParsedBlock[]): string[] {
  return blocks.map((b) => (b.type === 'table' ? `TABLE(${b.rows.length})` : b.type === 'list' ? b.items.join(' / ') : b.text));
}

describe('assemblePages', () => {
  const pages: PageLines[] = [
    body(1, 3, [
      line(80, [[72, 'Annual Supplier Review']], { size: 20, font: 'F2' }),
      ...prose(120, [
        'This review covers every supplier that delivered goods to Northwind during the',
        'year and summarises delivery times, defect rates and spend by category.',
      ]),
      ...prose(170, [
        'Suppliers are scored every quarter by the purchasing team. Scores below the',
        'agreed threshold trigger a corrective action plan that the supplier must',
      ]),
    ]),
    body(2, 3, [
      ...prose(80, ['complete within sixty days of being notified by the purchasing team.']),
      line(120, [[72, '1. Spend by supplier']], { size: 14, font: 'F2' }),
      cells(150, [[72, 'Supplier'], [260, 'Category'], [440, 'Spend']], 'F2'),
      cells(166, [[72, 'Contoso Furniture'], [260, 'Furniture'], [440, '$410,000']]),
      cells(182, [[72, 'Fabrikam Audio'], [260, 'Electronics'], [440, '$95,500']]),
      cells(198, [[72, 'Litware Paper'], [260, 'Stationery'], [440, '$12,250']]),
      cells(214, [[72, 'Adatum Logistics'], [260, 'Freight'], [440, '$60,000']]),
      cells(230, [[72, 'Tailspin Toys'], [260, 'Promotional'], [440, '$8,900']]),
      cells(246, [[72, 'Proseware Labs'], [260, 'Software'], [440, '$150,000']]),
      cells(262, [[72, 'Wingtip Travel'], [260, 'Travel'], [440, '$33,400']]),
    ]),
    body(3, 3, [
      cells(80, [[72, 'Supplier'], [260, 'Category'], [440, 'Spend']], 'F2'),
      cells(96, [[72, 'Woodgrove Bank'], [260, 'Finance'], [440, '$5,000']]),
      cells(112, [[72, 'Fourth Coffee'], [260, 'Catering'], [440, '$21,700']]),
      ...prose(160, ['Total spend increased by eight percent compared with the previous year.']),
    ]),
  ];

  it('removes furniture, merges a paragraph across pages and continues the table', () => {
    const { blocks, furnitureLines } = assemblePages(pages);
    expect(furnitureLines).toBe(6);
    expect(texts(blocks)).toEqual([
      'Annual Supplier Review',
      'This review covers every supplier that delivered goods to Northwind during the year and summarises delivery times, defect rates and spend by category.',
      'Suppliers are scored every quarter by the purchasing team. Scores below the agreed threshold trigger a corrective action plan that the supplier must complete within sixty days of being notified by the purchasing team.',
      '1. Spend by supplier',
      'TABLE(9)',
      'Total spend increased by eight percent compared with the previous year.',
    ]);
    const table = blocks.find((b): b is TableBlock => b.type === 'table');
    expect(table?.header).toEqual(['Supplier', 'Category', 'Spend']);
    expect(table?.page).toBe(2);
    expect(table?.pageEnd).toBe(3);
    expect(table?.rows.at(-1)).toEqual(['Fourth Coffee', 'Catering', '$21,700']);
    // The merged paragraph keeps the page where it started.
    expect(blocks[2]?.page).toBe(1);
    expect(blocks.at(-1)?.page).toBe(3);
  });

  it('measures the body style from the most common text', () => {
    const style = measureDocStyle(pages);
    expect(style.bodySize).toBe(10);
    expect(style.bodyFont).toBe('F1');
    expect(style.leading).toBeGreaterThanOrEqual(13);
    expect(style.leading).toBeLessThanOrEqual(16);
    expect(style.headingSizes.slice(0, 2)).toEqual([20, 14]);
  });

  it('returns nothing for empty input', () => {
    expect(assemblePages([]).blocks).toEqual([]);
    expect(assemblePages([page(1, [])]).blocks).toEqual([]);
  });
});
