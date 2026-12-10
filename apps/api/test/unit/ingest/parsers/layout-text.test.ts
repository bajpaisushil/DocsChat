import { describe, expect, it } from 'vitest';
import { classifyHeading, levelForSize } from '../../../../src/ingest/layout/headings.js';
import { textLinesToBlocks } from '../../../../src/ingest/layout/paragraphs.js';
import {
  endsSentence,
  isAllCaps,
  joinWrappedLines,
  looksNumeric,
  parseListMarker,
  parseNumbering,
} from '../../../../src/ingest/layout/text.js';
import { STYLE, line } from './helpers.js';

describe('text heuristics', () => {
  it('parses list markers', () => {
    expect(parseListMarker('• Book early')).toEqual({ ordered: false, rest: 'Book early' });
    expect(parseListMarker('- item')).toEqual({ ordered: false, rest: 'item' });
    expect(parseListMarker('3. Submit the report')).toEqual({ ordered: true, rest: 'Submit the report' });
    expect(parseListMarker('(iv) Fourth')).toEqual({ ordered: true, rest: 'Fourth' });
    expect(parseListMarker('b) second')).toEqual({ ordered: true, rest: 'second' });
    expect(parseListMarker('J. Smith')).toBeNull();
    expect(parseListMarker('$75 per day')).toBeNull();
  });

  it('parses heading numbering', () => {
    expect(parseNumbering('4. Reimbursement Limits')).toMatchObject({ kind: 'decimal', depth: 1, rest: 'Reimbursement Limits' });
    expect(parseNumbering('4.5 Limits by category')).toMatchObject({ kind: 'decimal', depth: 2 });
    expect(parseNumbering('2.3.1 Details')).toMatchObject({ kind: 'decimal', depth: 3 });
    expect(parseNumbering('ARTICLE IV Termination')).toMatchObject({ kind: 'part', rest: 'Termination' });
    expect(parseNumbering('Section 12: Notices')).toMatchObject({ kind: 'section', rest: 'Notices' });
    expect(parseNumbering('Appendix B Rates')).toMatchObject({ kind: 'appendix', rest: 'Rates' });
    expect(parseNumbering('Policy owners')).toBeNull();
  });

  it('recognises numbers, capitals and sentence ends', () => {
    // Money with a unit ("$75 per day") counts as a number: such columns are data, not labels.
    for (const t of ['$1,250.00', '12%', '(3,400)', '-7.5', '1,000 – 2,000', '€ 90', '$75 per day', '2026-03-31']) {
      expect(looksNumeric(t)).toBe(true);
    }
    for (const t of ['Hotel', 'Economy class', 'NW-1001']) expect(looksNumeric(t)).toBe(false);
    expect(isAllCaps('WAREHOUSE SAFETY NOTICE')).toBe(true);
    expect(isAllCaps('Warehouse')).toBe(false);
    expect(endsSentence('It ends here.')).toBe(true);
    expect(endsSentence('and continues')).toBe(false);
  });

  it('joins wrapped lines and repairs hyphenation', () => {
    expect(joinWrappedLines(['The team will reim-', 'burse approved claims.'])).toBe('The team will reimburse approved claims.');
    // A hyphen before a capital or digit is a real hyphen.
    expect(joinWrappedLines(['A well-known Acme-', 'Northwind deal'])).toBe('A well-known Acme-Northwind deal');
    expect(joinWrappedLines(['Pages 10-', '12 are blank'])).toBe('Pages 10-12 are blank');
    expect(joinWrappedLines(['first', 'second'])).toBe('first second');
  });
});

describe('classifyHeading', () => {
  it('uses size, numbering, capitals and font', () => {
    const big = line(100, [[72, 'Acme Corp Travel Policy']], { size: 20, font: 'F2' });
    expect(classifyHeading(big, {}, STYLE)).toBe(1);
    const numbered = line(200, [[72, '4.5 Limits by category']], { size: 12, font: 'F2' });
    expect(classifyHeading(numbered, {}, STYLE)).toBe(2);
    const caps = line(300, [[72, 'GENERAL TERMS']], { font: 'F2' });
    expect(classifyHeading(caps, {}, STYLE)).not.toBeNull();
  });

  it('does not promote sentences or plain list items', () => {
    const body = line(200, [[72, 'This is a normal sentence in the body.']]);
    expect(classifyHeading(body, {}, STYLE)).toBeNull();
    const item = line(214, [[72, '1. Photograph every receipt']]);
    const prev = line(200, [[72, 'Follow these steps']]);
    const next = line(228, [[72, '2. Create a report']]);
    expect(classifyHeading(item, { prev, next }, STYLE)).toBeNull();
    const longBig = line(300, [[72, 'A long sentence set in a large font that keeps going and going with many words.']], {
      size: 14,
    });
    expect(classifyHeading(longBig, {}, STYLE)).toBeNull();
  });

  it('maps sizes to levels', () => {
    expect(levelForSize(20, STYLE)).toBe(1);
    expect(levelForSize(14, STYLE)).toBe(2);
    expect(levelForSize(12, STYLE)).toBe(3);
    expect(levelForSize(16, STYLE)).toBe(2);
  });
});

describe('textLinesToBlocks', () => {
  it('builds headings, paragraphs and lists with page numbers', () => {
    const lines = [
      line(72, [[72, '3. Booking and Approval']], { size: 14, font: 'F2' }),
      line(100, [[72, 'All flights must be booked through the corporate travel portal or the']]),
      line(114, [[72, 'approved agency. Bookings made elsewhere are reimbursed only if they were']]),
      line(128, [[72, 'cheaper.']]),
      line(152, [[72, 'A second paragraph starts after a larger gap.']]),
      line(176, [[72, '•'], [84, 'Book flights at least 14 days before departure to get']]),
      line(190, [[84, 'the best fares.']]),
      line(204, [[72, '•'], [84, 'Choose refundable fares only when needed.']]),
    ];
    const blocks = textLinesToBlocks(lines, 2, STYLE);
    expect(blocks).toEqual([
      { type: 'heading', page: 2, level: 1, text: '3. Booking and Approval' },
      {
        type: 'paragraph',
        page: 2,
        text: 'All flights must be booked through the corporate travel portal or the approved agency. Bookings made elsewhere are reimbursed only if they were cheaper.',
      },
      { type: 'paragraph', page: 2, text: 'A second paragraph starts after a larger gap.' },
      {
        type: 'list',
        page: 2,
        ordered: false,
        items: ['Book flights at least 14 days before departure to get the best fares.', 'Choose refundable fares only when needed.'],
      },
    ]);
  });

  it('starts a new paragraph after a short last line that ends a sentence', () => {
    const lines = [
      line(100, [[72, 'The first paragraph has a full line of text that reaches the margin and']]),
      line(114, [[72, 'ends here.']]),
      line(128, [[72, 'The second paragraph begins on the next line without extra spacing at all.']]),
    ];
    const blocks = textLinesToBlocks(lines, 1, STYLE);
    expect(blocks.map((b) => (b.type === 'paragraph' ? b.text : ''))).toEqual([
      'The first paragraph has a full line of text that reaches the margin and ends here.',
      'The second paragraph begins on the next line without extra spacing at all.',
    ]);
  });
});
