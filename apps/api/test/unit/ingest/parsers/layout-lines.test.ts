import { describe, expect, it } from 'vitest';
import { buildLines, cleanText, itemsToRuns, multiplyMatrix, splitSegments, type RawTextItem } from '../../../../src/ingest/layout/lines.js';
import type { TextRun } from '../../../../src/ingest/layout/types.js';

const VIEWPORT_0 = { transform: [1, 0, 0, -1, 0, 792], width: 612, height: 792, scale: 1 };

const item = (str: string, x: number, y: number, size = 10, fontName = 'F1', rotation: 0 | 90 = 0): RawTextItem => ({
  str,
  transform: rotation === 0 ? [size, 0, 0, size, x, y] : [0, size, -size, 0, x, y],
  width: str.length * size * 0.5,
  fontName,
});

const run = (text: string, x: number, y: number, size = 10, font = 'F1'): TextRun => ({
  text,
  x,
  y,
  width: text.length * size * 0.5,
  size,
  font,
});

describe('itemsToRuns', () => {
  it('flips PDF user space into top-down page space', () => {
    const { runs, width, height } = itemsToRuns([item('Hello', 72, 700)], VIEWPORT_0);
    expect(width).toBe(612);
    expect(height).toBe(792);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.x).toBeCloseTo(72);
    expect(runs[0]?.y).toBeCloseTo(92);
    expect(runs[0]?.size).toBeCloseTo(10);
  });

  it('drops whitespace-only items (pdfjs gap markers)', () => {
    const { runs } = itemsToRuns([item(' ', 100, 700), item('', 100, 700), item('A', 72, 700)], VIEWPORT_0);
    expect(runs.map((r) => r.text)).toEqual(['A']);
  });

  it('handles a page rotated by /Rotate 90 through the viewport transform', () => {
    // pdfjs viewport for rotation 90 of a 612x792 page: maps (x, y) -> (y, x) in a 792x612 view.
    const viewport = { transform: [0, 1, 1, 0, 0, 0], width: 792, height: 612, scale: 1 };
    // Content drawn running upwards so it reads upright once the page is rotated for display;
    // the next line down is further right in PDF space.
    const items = [item('Second line', 114, 72, 10, 'F1', 90), item('First line', 100, 72, 10, 'F1', 90)];
    const { runs, width, height } = itemsToRuns(items, viewport);
    expect(runs).toHaveLength(2);
    expect(width).toBe(792);
    expect(height).toBe(612);
    const lines = buildLines(runs);
    expect(lines.map((l) => l.text)).toEqual(['First line', 'Second line']);
  });

  it('normalises content that is itself rotated on an unrotated page', () => {
    // Text running upwards (90° counter-clockwise), e.g. a landscape table placed on a portrait page.
    const up = (str: string, x: number, y: number): RawTextItem => ({ str, transform: [0, 10, -10, 0, x, y], width: str.length * 5, fontName: 'F1' });
    const { runs } = itemsToRuns([up('Top row', 100, 100), up('Next row', 114, 100)], VIEWPORT_0);
    const lines = buildLines(runs);
    expect(lines.map((l) => l.text)).toEqual(['Top row', 'Next row']);
  });

  it('drops skewed watermark text that differs from the dominant direction', () => {
    const c = Math.cos(Math.PI / 4) * 40;
    const watermark: RawTextItem = { str: 'CONFIDENTIAL', transform: [c, c, -c, c, 200, 400], width: 300, fontName: 'F2' };
    const { runs, skippedChars } = itemsToRuns([item('Body text here', 72, 700), item('More body', 72, 686), watermark], VIEWPORT_0);
    expect(runs.map((r) => r.text)).toEqual(['Body text here', 'More body']);
    expect(skippedChars).toBe('CONFIDENTIAL'.length);
  });

  it('multiplies matrices like pdfjs Util.transform', () => {
    expect(multiplyMatrix([1, 0, 0, -1, 0, 792], [10, 0, 0, 10, 72, 700])).toEqual([10, 0, 0, -10, 72, 92]);
  });
});

describe('buildLines / splitSegments', () => {
  it('groups runs on the same baseline and orders lines top to bottom', () => {
    const lines = buildLines([run('world', 100, 100.4), run('Second', 72, 114), run('Hello', 72, 100)]);
    expect(lines.map((l) => l.text)).toEqual(['Hello world', 'Second']);
    expect(lines[0]?.segments).toHaveLength(1);
  });

  it('splits a line into segments at gaps wider than ~1 em', () => {
    const lines = buildLines([run('Meals', 72, 100), run('$75 per day', 200, 100), run('Always', 320, 100)]);
    expect(lines[0]?.segments.map((s) => s.text)).toEqual(['Meals', '$75 per day', 'Always']);
  });

  it('inserts a space between runs separated by a word gap, not between touching runs', () => {
    const segs = splitSegments([run('Hel', 72, 100), run('lo', 87, 100), run('there', 100, 100)]);
    expect(segs.map((s) => s.text)).toEqual(['Hello there']);
  });

  it('keeps a lone list marker with its text (tab stop after the bullet)', () => {
    const segs = splitSegments([run('•', 72, 100), run('Book flights early', 100, 100)]);
    expect(segs.map((s) => s.text)).toEqual(['• Book flights early']);
    const numbered = splitSegments([run('1.2', 72, 100), run('Scope', 110, 100)]);
    expect(numbered.map((s) => s.text)).toEqual(['1.2 Scope']);
  });

  it('does not join a lone marker to text far away on the same baseline (another column)', () => {
    // A bullet in the first column of a three-column page, and a sentence of the third column.
    const segs = splitSegments([run('•', 48, 100), run('amount on line 6.', 402, 100)]);
    expect(segs.map((s) => s.text)).toEqual(['•', 'amount on line 6.']);
  });

  it('records the dominant font size and font of a line', () => {
    const lines = buildLines([run('Big heading text', 72, 100, 14, 'Bold'), run('x', 300, 100, 8, 'F1')]);
    expect(lines[0]?.size).toBe(14);
    expect(lines[0]?.font).toBe('Bold');
  });
});

describe('cleanText', () => {
  it('collapses dot leaders, soft hyphens and odd spaces', () => {
    expect(cleanText('Introduction ........ 3')).toBe('Introduction … 3');
    expect(cleanText('re­imburse now')).toBe('reimburse now');
  });
});
