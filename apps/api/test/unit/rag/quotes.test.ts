import { describe, expect, it } from 'vitest';
import { quotesItsSources } from '../../../src/rag/quotes.js';

const sources = [
  { marker: 1, content: '# Opening hours\n\nThe Lisbon office is open from 9:30 to 17:45 on weekdays. It is closed on public holidays.' },
  { marker: 2, content: 'Dr. Reyes approves leave of more than 10 days. Carry-over is capped at 5 days.' },
];

describe('quotesItsSources', () => {
  it('accepts a sentence copied from the passage it cites', () => {
    expect(quotesItsSources('The Lisbon office is open from 9:30 to 17:45 on weekdays [1].', sources)).toBe(true);
    expect(quotesItsSources('The Lisbon office is open from 9:30 to 17:45 on weekdays. [1]', sources)).toBe(true);
  });

  it('ignores case, spacing, quotation marks and punctuation', () => {
    expect(quotesItsSources('"the lisbon office is open from 9:30 to 17:45  on weekdays" [1]', sources)).toBe(true);
    expect(quotesItsSources('Answer: It is closed on public holidays [1].', sources)).toBe(true);
  });

  it('accepts part of a sentence and a quote that runs over two sentences', () => {
    expect(quotesItsSources('open from 9:30 to 17:45 [1]', sources)).toBe(true);
    expect(
      quotesItsSources('The Lisbon office is open from 9:30 to 17:45 on weekdays. It is closed on public holidays. [1]', sources),
    ).toBe(true);
  });

  it('accepts quotes from two passages, each with its own citation', () => {
    expect(quotesItsSources('It is closed on public holidays [1]. Carry-over is capped at 5 days [2].', sources)).toBe(true);
    expect(quotesItsSources('Carry-over is capped at 5 days [2]. It is closed on public holidays [1].', sources)).toBe(true);
  });

  it('does not split a quote at an abbreviation', () => {
    expect(quotesItsSources('Dr. Reyes approves leave of more than 10 days [2].', sources)).toBe(true);
  });

  it('rejects a changed word, even when every figure is right', () => {
    expect(quotesItsSources('The Lisbon office is closed from 9:30 to 17:45 on weekdays [1].', sources)).toBe(false);
    expect(quotesItsSources('The Lisbon office opens at 9:30 and shuts at 17:45 [1].', sources)).toBe(false);
  });

  it('rejects words stitched together from different places', () => {
    expect(quotesItsSources('The Lisbon office is closed on public holidays [1].', sources)).toBe(false);
  });

  it('rejects a quote that is in another passage than the one cited', () => {
    expect(quotesItsSources('Carry-over is capped at 5 days [1].', sources)).toBe(false);
    expect(quotesItsSources('Carry-over is capped at 5 days [3].', sources)).toBe(false);
  });

  it('rejects text without a citation, before or after a quote', () => {
    expect(quotesItsSources('The Lisbon office is open from 9:30 to 17:45 on weekdays.', sources)).toBe(false);
    expect(quotesItsSources('It is closed on public holidays [1]. So plan around them.', sources)).toBe(false);
    expect(quotesItsSources('Good news! It is closed on public holidays [1].', sources)).toBe(false);
  });

  it('rejects a quote too short to mean anything, and an empty answer', () => {
    expect(quotesItsSources('17:45 [1]', sources)).toBe(false);
    expect(quotesItsSources('[1]', sources)).toBe(false);
    expect(quotesItsSources('', sources)).toBe(false);
  });
});
