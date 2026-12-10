import { describe, expect, it } from 'vitest';
import { furnitureKey, isPageNumberText, removePageFurniture } from '../../../../src/ingest/layout/furniture.js';
import { line, page } from './helpers.js';

function policyPage(n: number, total: number, body: string[]) {
  return page(n, [
    line(42, [
      [72, 'Acme Corp · Travel Policy'],
      [480, `Version 1.0`],
    ]),
    ...body.map((t, i) => line(200 + i * 14, [[72, t]])),
    line(748, [[200, 'Confidential — internal use only']]),
    line(762, [[280, `Page ${n} of ${total}`]]),
  ]);
}

describe('isPageNumberText', () => {
  it.each(['3', 'Page 3', 'page 3 of 10', 'Page 12 of 200', '- 3 -', '— 7 —', '3 / 10', '(4)', 'iv', 'xii', 'p. 5'])(
    'accepts %s',
    (text) => expect(isPageNumberText(text)).toBe(true),
  );
  it.each(['Chapter 3', '3. Scope', 'Total 250', 'civil', 'Page three', '2026 Annual Report', ''])('rejects %s', (text) =>
    expect(isPageNumberText(text)).toBe(false),
  );
});

describe('furnitureKey', () => {
  it('replaces digits so running footers match across pages', () => {
    expect(furnitureKey('Page 3 of 10')).toBe(furnitureKey('Page 11 of 10'));
    expect(furnitureKey('  Acme   Corp ')).toBe('acme corp');
  });
});

describe('removePageFurniture', () => {
  it('removes repeated headers, footers and page numbers but keeps body text', () => {
    const pages = [1, 2, 3, 4].map((n) => policyPage(n, 4, [`Body line one of page ${n}.`, 'Shared body sentence.']));
    const { pages: out, removedLines } = removePageFurniture(pages);
    expect(removedLines).toBe(12);
    for (const p of out) {
      expect(p.lines.map((l) => l.text)).toEqual([`Body line one of page ${p.page}.`, 'Shared body sentence.']);
    }
  });

  it('does not treat repeated body text in the middle of the page as furniture', () => {
    const pages = [1, 2, 3].map((n) => page(n, [line(400, [[72, 'Note: all amounts are in USD.']]), line(420, [[72, `Unique ${n}`]])]));
    const { pages: out } = removePageFurniture(pages);
    expect(out.every((p) => p.lines.length === 2)).toBe(true);
  });

  it('needs the text on at least half of the pages (and at least 3)', () => {
    const header = () => line(40, [[72, 'Draft for discussion']], {});
    const pages = [1, 2, 3, 4, 5, 6, 7, 8].map((n) =>
      page(n, [...(n <= 3 ? [header()] : []), line(300, [[72, `Body ${n}`]])]),
    );
    // 3 of 8 pages < 50%: kept.
    expect(removePageFurniture(pages).pages[0]?.lines.map((l) => l.text)).toContain('Draft for discussion');
    // Two-page documents never lose repeated lines, only bare page numbers.
    const two = [1, 2].map((n) => page(n, [line(40, [[72, 'Same header']]), line(300, [[72, 'Body']]), line(760, [[300, String(n)]])]));
    expect(removePageFurniture(two).pages.map((p) => p.lines.map((l) => l.text))).toEqual([
      ['Same header', 'Body'],
      ['Same header', 'Body'],
    ]);
  });

  it('drops the page-number segment of a footer line and keeps the rest when it is unique', () => {
    const pages = [1, 2].map((n) =>
      page(n, [
        line(300, [[72, 'Body']]),
        line(760, [
          [72, `Section ${n === 1 ? 'Alpha' : 'Beta'} summary`],
          [500, `Page ${n}`],
        ]),
      ]),
    );
    const out = removePageFurniture(pages).pages;
    expect(out[0]?.lines.map((l) => l.text)).toEqual(['Body', 'Section Alpha summary']);
  });

  it('keeps a table header that is repeated at the top of every page', () => {
    const cells = (y: number, texts: string[]) =>
      line(
        y,
        texts.map((t, i): [number, string] => [72 + i * 150, t]),
      );
    const pages = [1, 2, 3, 4].map((n) =>
      page(n, [
        cells(80, ['Item', 'Quantity', 'Price']),
        cells(94, [`Widget ${n}`, String(n), `$${n}.00`]),
        line(300, [[72, `Body ${n}`]]),
      ]),
    );
    const out = removePageFurniture(pages);
    expect(out.removedLines).toBe(0);
    expect(out.pages[2]?.lines[0]?.text).toContain('Item');
  });

  it('keeps repeated lines whose numbers do not follow the page number', () => {
    const pages = [1, 2, 3, 4].map((n) =>
      page(n, [line(60, [[72, `Results for district ${[17, 4, 52, 9][n - 1] ?? 0}`]]), line(300, [[72, `Body ${n}`]]), line(760, [[300, `- ${n + 2} -`]])]),
    );
    const out = removePageFurniture(pages);
    expect(out.removedLines).toBe(4);
    expect(out.pages[1]?.lines.map((l) => l.text)).toEqual(['Results for district 4', 'Body 2']);
    // A running footer with the page number offset by a fixed amount is still furniture.
    const offset = [1, 2, 3].map((n) =>
      page(n, [line(300, [[72, `Body ${n}`]]), line(760, [[72, `Annual report 2026 · page ${n + 4}`]])]),
    );
    expect(removePageFurniture(offset).pages.map((p) => p.lines.length)).toEqual([1, 1, 1]);
  });

  it('ignores pages without text when counting', () => {
    const pages = [
      policyPage(1, 5, ['a']),
      page(2, []),
      page(3, []),
      policyPage(4, 5, ['b']),
      policyPage(5, 5, ['c']),
    ];
    const out = removePageFurniture(pages).pages;
    expect(out.map((p) => p.lines.map((l) => l.text))).toEqual([['a'], [], [], ['b'], ['c']]);
  });
});
