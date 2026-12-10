import { describe, expect, it } from 'vitest';
import { assemblePages } from '../../../../src/ingest/layout/assemble.js';
import { findColumnGutter, splitIntoFlows } from '../../../../src/ingest/layout/columns.js';
import type { Line } from '../../../../src/ingest/layout/types.js';
import { makeLine } from '../../../../src/ingest/layout/lines.js';
import { line, page, seg } from './helpers.js';

const LEFT_X = 54;
const RIGHT_X = 318;
const COL_WIDTH = 240;

/** A full-width prose line of a column (fills the column like wrapped text does). */
const colSeg = (x: number, y: number, text: string, width = COL_WIDTH) => seg(text, x, y, { width });

function twoColumnLines(): Line[] {
  const lines: Line[] = [makeLine([seg('The Future of Urban Cycling', 180, 90, { size: 22, width: 260, font: 'Bold' })])];
  const left = [
    'Left column sentence one continues here',
    'and wraps onto the next line of the left',
    'column where the story goes on about the',
    'city. Left column ends with this line.',
    'Another left paragraph starts here and',
    'goes on for a couple more lines so that',
    'the column has enough text in it to read',
    'and finishes the left column of the page.',
  ];
  const right = [
    'Right column opens with the findings of',
    'the survey of riders across the city and',
    'what they asked for in the next decade.',
    'Right column keeps going with details on',
    'parking and lighting for winter months.',
    'Respondents who already ride every day',
    'asked mainly for wider and safer lanes on',
    'the main roads. The right column ends here.',
  ];
  left.forEach((t, i) => {
    const r = right[i] ?? '';
    // Same baselines in both columns: one physical line holds a segment from each column.
    lines.push(makeLine([colSeg(LEFT_X, 150 + i * 13, t, i === 3 ? 150 : COL_WIDTH), colSeg(RIGHT_X, 150 + i * 13, r)]));
  });
  return lines;
}

describe('findColumnGutter', () => {
  it('finds the gutter of a two-column article even when baselines line up', () => {
    const gutter = findColumnGutter(twoColumnLines(), 612, 10);
    expect(gutter).not.toBeNull();
    expect(gutter?.x0).toBeGreaterThanOrEqual(LEFT_X + 150);
    expect(gutter?.x1).toBeLessThanOrEqual(RIGHT_X);
  });

  it('returns null for single-column pages', () => {
    const lines = Array.from({ length: 12 }, (_, i) => makeLine([seg(`Full width prose line number ${i}`, 72, 100 + i * 14, { width: 460 })]));
    expect(findColumnGutter(lines, 612, 10)).toBeNull();
  });

  it('does not mistake a two-column table of short cells for a two-column page', () => {
    const lines = Array.from({ length: 12 }, (_, i) =>
      line(100 + i * 18, [
        [72, `Item ${i}`],
        [340, `$${(i + 1) * 10}.00`],
      ]),
    );
    expect(findColumnGutter(lines, 612, 10)).toBeNull();
  });
});

describe('splitIntoFlows', () => {
  it('reads the spanning title, then the left column, then the right column', () => {
    const lines = twoColumnLines();
    const flows = splitIntoFlows(lines, findColumnGutter(lines, 612, 10));
    expect(flows.map((f) => f.kind)).toEqual(['full', 'left', 'right']);
    expect(flows[1]?.lines[0]?.text).toMatch(/^Left column sentence one/);
    expect(flows[2]?.lines[0]?.text).toMatch(/^Right column opens/);
  });

  it('returns one flow without a gutter', () => {
    const lines = [line(100, [[72, 'a']]), line(114, [[72, 'b']])];
    expect(splitIntoFlows(lines, null)).toEqual([{ kind: 'full', lines }]);
  });
});

describe('two-column pages end to end', () => {
  it('produces prose in column order and no table', () => {
    const { blocks } = assemblePages([page(1, twoColumnLines())]);
    expect(blocks.some((b) => b.type === 'table')).toBe(false);
    const text = blocks.map((b) => (b.type === 'paragraph' || b.type === 'heading' ? b.text : '')).join('\n');
    expect(text.indexOf('Left column ends with this line.')).toBeGreaterThan(-1);
    expect(text.indexOf('Left column ends with this line.')).toBeLessThan(text.indexOf('Right column opens'));
    expect(text.indexOf('The Future of Urban Cycling')).toBe(0);
  });
});
