import { describe, expect, it } from 'vitest';
import { assemblePages } from '../../../../src/ingest/layout/assemble.js';
import { findColumnGutter, findColumnGutters, splitIntoFlows } from '../../../../src/ingest/layout/columns.js';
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

/** Three columns of wrapped prose, as in a tax guide: x = 48, 222 and 402, each 162 wide. */
const THREE_X = [48, 222, 402] as const;
const THREE_WIDTH = 162;

function threeColumnLines(rows = 14): Line[] {
  const lines: Line[] = [makeLine([seg('Chapter 10. Standard Deduction', 48, 60, { size: 18, width: 516, font: 'Bold' })])];
  for (let i = 0; i < rows; i++) {
    const y = 100 + i * 11;
    lines.push(
      makeLine([
        seg(`first column line ${i} runs to the edge`, THREE_X[0], y, { size: 8, width: THREE_WIDTH }),
        seg(`second column line ${i} keeps on going`, THREE_X[1], y, { size: 8, width: THREE_WIDTH }),
        // The last line of a paragraph is short, like real text.
        seg(`third column line ${i} is the last one`, THREE_X[2], y, { size: 8, width: i === 6 ? 90 : THREE_WIDTH }),
      ]),
    );
  }
  return lines;
}

/** The page that opens a part: a title in the first column, an introduction across the other two, then three columns. */
function partOpenerLines(): Line[] {
  const lines: Line[] = [];
  const title = ['Standard', 'Deduction,', 'Itemized', 'Deductions'];
  for (let i = 0; i < 4; i++) {
    lines.push(
      makeLine([
        seg(title[i] ?? '', THREE_X[0], 60 + i * 12, { size: 10.5, width: 70, font: 'Bold' }),
        seg(`introduction line ${i} that runs across the second and third columns`, THREE_X[1], 60 + i * 12, { size: 10.5, width: 342 }),
      ]),
    );
  }
  for (const l of threeColumnLines(18).slice(1)) lines.push(l);
  return lines;
}

describe('findColumnGutters', () => {
  it('returns the single gutter of a two-column page', () => {
    const gutters = findColumnGutters(twoColumnLines(), 612, 10);
    expect(gutters).toHaveLength(1);
    expect(gutters[0]).toEqual(findColumnGutter(twoColumnLines(), 612, 10));
  });

  it('finds both gutters of a three-column page', () => {
    const gutters = findColumnGutters(threeColumnLines(), 612, 8);
    expect(gutters).toHaveLength(2);
    expect(gutters[0]?.x0).toBeCloseTo(THREE_X[0] + THREE_WIDTH, 0);
    expect(gutters[0]?.x1).toBeCloseTo(THREE_X[1], 0);
    expect(gutters[1]?.x0).toBeCloseTo(THREE_X[1] + THREE_WIDTH, 0);
    expect(gutters[1]?.x1).toBeCloseTo(THREE_X[2], 0);
  });

  it('returns none for a single-column page', () => {
    const lines = Array.from({ length: 14 }, (_, i) => makeLine([seg(`Full width prose line number ${i}`, 72, 100 + i * 14, { width: 460 })]));
    expect(findColumnGutters(lines, 612, 10)).toEqual([]);
  });

  it('does not mistake a three-column table of short cells for three columns of prose', () => {
    const lines = Array.from({ length: 14 }, (_, i) =>
      line(100 + i * 16, [
        [48, `Item ${i}`],
        [222, `${i + 1} units`],
        [402, `$${(i + 1) * 10}.00`],
      ]),
    );
    expect(findColumnGutters(lines, 612, 10)).toEqual([]);
  });

  it('does not split a table whose first column is short labels and the others long text', () => {
    const lines = Array.from({ length: 14 }, (_, i) =>
      makeLine([
        seg(`Row ${i}`, 48, 100 + i * 12, { size: 8, width: 30 }),
        seg(`a description that fills this cell ${i}`, 222, 100 + i * 12, { size: 8, width: THREE_WIDTH }),
        seg(`another description, also long ${i}`, 402, 100 + i * 12, { size: 8, width: THREE_WIDTH }),
      ]),
    );
    expect(findColumnGutters(lines, 612, 8)).toEqual([]);
  });

  it('finds both gutters when an introduction runs across two of the three columns', () => {
    const gutters = findColumnGutters(partOpenerLines(), 612, 8);
    expect(gutters).toHaveLength(2);
    expect(gutters[1]?.x0).toBeCloseTo(THREE_X[1] + THREE_WIDTH, 0);
  });

  it('ignores the indent of a bulleted list inside a column', () => {
    const lines = threeColumnLines(20).map((l, i) => {
      if (i === 0) return l;
      const [first, second, third] = l.segments;
      if (!first || !second || !third) return l;
      // The middle column is one long bulleted list: a bullet, a small gap, then the text.
      const y = second.y;
      return makeLine([
        first,
        seg('•', THREE_X[1], y, { size: 8, width: 4 }),
        seg('list item text that wraps to the edge', THREE_X[1] + 12, y, { size: 8, width: THREE_WIDTH - 12 }),
        third,
      ]);
    });
    const gutters = findColumnGutters(lines, 612, 8);
    expect(gutters).toHaveLength(2);
    expect(gutters[0]?.x1).toBeCloseTo(THREE_X[1], 0);
  });

  it('needs a real page of text before it reads three columns', () => {
    expect(findColumnGutters(threeColumnLines(6), 612, 8)).toEqual([]);
  });
});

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
    expect(splitIntoFlows(lines, [])).toEqual([{ kind: 'full', lines }]);
  });

  it('reads three columns left to right, each from top to bottom', () => {
    const lines = threeColumnLines();
    const flows = splitIntoFlows(lines, findColumnGutters(lines, 612, 8));
    expect(flows.map((f) => f.kind)).toEqual(['full', 'left', 'middle', 'right']);
    expect(flows[1]?.lines.map((l) => l.text)).toEqual(Array.from({ length: 14 }, (_, i) => `first column line ${i} runs to the edge`));
    expect(flows[2]?.lines[0]?.text).toBe('second column line 0 keeps on going');
    expect(flows[3]?.lines.at(-1)?.text).toBe('third column line 13 is the last one');
  });

  it('keeps the text of another column in its column when a wide caption shares its baseline', () => {
    const lines = threeColumnLines();
    // A caption across the first two columns, with ordinary third-column text beside it.
    lines.splice(
      8,
      0,
      makeLine([
        seg('Table 6-1. Who Pays the Tax on U.S. Savings Bond Interest', 48, 100 + 6.5 * 11, { size: 8, width: 300 }),
        seg('third column text beside the caption', 402, 100 + 6.5 * 11, { size: 8, width: THREE_WIDTH }),
      ]),
    );
    const flows = splitIntoFlows(lines, findColumnGutters(lines, 612, 8));
    const caption = flows.find((f) => f.kind === 'full' && f.lines.some((l) => l.text.startsWith('Table 6-1.')));
    expect(caption?.lines.map((l) => l.text)).toEqual(['Table 6-1. Who Pays the Tax on U.S. Savings Bond Interest']);
    const third = flows.filter((f) => f.kind === 'right').flatMap((f) => f.lines.map((l) => l.text));
    expect(third).toContain('third column text beside the caption');
    expect(third).toHaveLength(15);
  });
});

describe('a part opener end to end', () => {
  it('keeps the introduction together, then reads the three columns in order', () => {
    const lines = partOpenerLines();
    const flows = splitIntoFlows(lines, findColumnGutters(lines, 612, 8));
    expect(flows.map((f) => f.kind)).toEqual(['full', 'left', 'middle', 'right']);
    expect(flows[0]?.lines.map((l) => l.text)).toEqual(
      Array.from({ length: 4 }, (_, i) => `introduction line ${i} that runs across the second and third columns`),
    );
    expect(flows[1]?.lines.slice(0, 5).map((l) => l.text)).toEqual([
      'Standard',
      'Deduction,',
      'Itemized',
      'Deductions',
      'first column line 0 runs to the edge',
    ]);
    expect(flows[2]?.lines[0]?.text).toBe('second column line 0 keeps on going');
  });
});

describe('three-column pages end to end', () => {
  it('produces prose in column order and no table', () => {
    const { blocks } = assemblePages([page(1, threeColumnLines())]);
    expect(blocks.some((b) => b.type === 'table')).toBe(false);
    const text = blocks.map((b) => (b.type === 'paragraph' || b.type === 'heading' ? b.text : '')).join('\n');
    expect(text.indexOf('first column line 13')).toBeGreaterThan(-1);
    expect(text.indexOf('first column line 13')).toBeLessThan(text.indexOf('second column line 0'));
    expect(text.indexOf('second column line 13')).toBeLessThan(text.indexOf('third column line 0'));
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
