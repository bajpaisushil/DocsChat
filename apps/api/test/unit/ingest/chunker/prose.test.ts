import { describe, expect, it } from 'vitest';
import { chunkDocument, estimateTokens } from '../../../../src/ingest/chunker.js';
import type { ChunkDraft } from '../../../../src/ingest/types.js';
import { doc, heading, list, nth, paragraph, range } from '../builders.js';

/* Prose chunking (docs/SPEC.md §2.5): budget, sentence boundaries, overlap, tiny trailing chunks,
 * section paths, page ranges and the OCR flag. */

const OPTS = { docTitle: 'Handbook' };
const TARGET = 380;
const MAX = 600;
const OVERLAP = 50;
const TINY = 60;

/** A numbered sentence of about 17 tokens, so that every sentence can be told apart. */
const sentence = (n: number): string => `Sentence number ${n} explains clause ${n} of the agreement in plain words.`;
const sentences = (from: number, to: number): string => range(from, to).map(sentence).join(' ');

/** The numbers of the sentences in a chunk, in order. Fails when the chunk holds anything but whole sentences. */
function sentenceNumbers(chunk: ChunkDraft): number[] {
  const numbers = [
    ...chunk.content.matchAll(/Sentence number (\d+) explains clause \1 of the agreement in plain words\./g),
  ].map((match) => Number(match[1]));
  expect(chunk.content.split(/\s+/).join(' ')).toBe(numbers.map(sentence).join(' '));
  return numbers;
}

describe('estimateTokens', () => {
  it('is about four characters per token, rounded up', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('x'.repeat(2400))).toBe(600);
  });
});

describe('chunkDocument: small documents', () => {
  it('keeps a tiny document as one chunk with the documented shape', () => {
    const chunks = chunkDocument(
      doc([heading(1, 'Lease', 1), paragraph('Rent is $1,200 per month.', { page: 1 })]),
      { docTitle: 'Lease.pdf' },
    );
    expect(chunks).toEqual([
      {
        index: 0,
        kind: 'text',
        sectionPath: 'Lease',
        pageStart: 1,
        pageEnd: 1,
        content: 'Rent is $1,200 per month.',
        embedText: 'Document: Lease.pdf\nSection: Lease\n\nRent is $1,200 per month.',
        tokenCount: 7,
        flags: {},
      },
    ]);
  });

  it('returns nothing for a document without text', () => {
    expect(chunkDocument(doc([]), OPTS)).toEqual([]);
    const blank = doc([heading(1, '  '), paragraph(' \n\t '), list(['', '   ']), paragraph('')]);
    expect(chunkDocument(blank, OPTS)).toEqual([]);
  });

  it('keeps the text of a heading that has no content under it', () => {
    const chunks = chunkDocument(doc([heading(1, 'Only a heading')]), OPTS);
    expect(chunks).toHaveLength(1);
    expect(nth(chunks, 0).content).toContain('Only a heading');
  });

  it('drops NUL characters, which Postgres cannot store', () => {
    const chunks = chunkDocument(
      doc([heading(1, 'Ti\u0000tle'), paragraph('Some\u0000 text here.'), list(['an\u0000 item'])]),
      OPTS,
    );
    expect(chunks.map((chunk) => [chunk.sectionPath, chunk.content])).toEqual([
      ['Title', 'Some text here.\n\n- an item'],
    ]);
    expect(nth(chunks, 0).embedText).not.toContain('\u0000');
  });
});

describe('chunkDocument: token budget', () => {
  it('packs prose up to about 380 tokens per chunk', () => {
    const chunks = chunkDocument(doc([heading(1, 'Terms'), paragraph(sentences(1, 120))]), OPTS);
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) expect(chunk.tokenCount).toBeLessThanOrEqual(TARGET);
    for (const chunk of chunks.slice(0, -1)) expect(chunk.tokenCount).toBeGreaterThan(TARGET * 0.8);
  });

  it('fills chunks from several paragraphs, not one chunk per paragraph', () => {
    const paragraphs = range(0, 29).map((i) => paragraph(sentences(i * 5 + 1, i * 5 + 5)));
    const chunks = chunkDocument(doc([heading(1, 'Terms'), ...paragraphs]), OPTS);
    expect(chunks.length).toBeLessThan(15);
    for (const chunk of chunks) expect(chunk.tokenCount).toBeLessThanOrEqual(TARGET);
    for (const chunk of chunks.slice(0, -1)) expect(chunk.tokenCount).toBeGreaterThan(TARGET / 2);
    // Paragraph breaks survive inside a chunk.
    expect(nth(chunks, 0).content).toContain(`${sentence(5)}\n\n${sentence(6)}`);
  });

  it('goes past the target rather than split a sentence, but never past the 600-token maximum', () => {
    // Each sentence is about 500 tokens: over the target, under the maximum.
    const big = (n: number): string =>
      `Clause ${n} lists ${'the parties, the premises, the term, the rent, '.repeat(42)}and nothing else.`;
    const chunks = chunkDocument(doc([paragraph([big(1), big(2), big(3)].join(' '))]), OPTS);
    expect(chunks.map((chunk) => chunk.content)).toEqual([big(1), big(2), big(3)]);
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBeGreaterThan(TARGET);
      expect(chunk.tokenCount).toBeLessThanOrEqual(MAX);
    }
  });

  it('cuts a very long paragraph without sentence ends at spaces, losing nothing', () => {
    const text = range(1, 3000)
      .map((n) => `w${n}`)
      .join(' ');
    const chunks = chunkDocument(doc([paragraph(text)]), OPTS);
    expect(chunks.length).toBeGreaterThan(5);
    for (const chunk of chunks) expect(chunk.tokenCount).toBeLessThanOrEqual(MAX);
    // Joining the chunks with spaces gives the paragraph back: no word was cut, dropped or repeated.
    expect(chunks.map((chunk) => chunk.content).join(' ')).toBe(text);
  });

  it('cuts a single unbroken token only because it has to', () => {
    const token = range(0, 1999)
      .map((n) => String(n).padStart(5, '0'))
      .join('');
    const chunks = chunkDocument(doc([paragraph(token)]), OPTS);
    for (const chunk of chunks) expect(chunk.tokenCount).toBeLessThanOrEqual(MAX);
    expect(chunks.map((chunk) => chunk.content).join('')).toBe(token);
  });

  it('honours custom limits', () => {
    const chunks = chunkDocument(doc([paragraph(sentences(1, 120))]), {
      ...OPTS,
      targetTokens: 100,
      maxTokens: 150,
      overlapTokens: 20,
    });
    expect(chunks.length).toBeGreaterThan(20);
    for (const chunk of chunks) expect(chunk.tokenCount).toBeLessThanOrEqual(100);
    expect([...new Set(chunks.flatMap(sentenceNumbers))]).toEqual(range(1, 120));
  });

  it('copes with limits that make no sense', () => {
    const document = doc([paragraph(sentences(1, 60))]);
    // A maximum below 32 tokens is raised to 32; the target can never be above the maximum.
    const cramped = chunkDocument(document, { ...OPTS, targetTokens: 1000, maxTokens: 5 });
    for (const chunk of cramped) expect(chunk.tokenCount).toBeLessThanOrEqual(32);
    expect([...new Set(cramped.flatMap(sentenceNumbers))]).toEqual(range(1, 60));
    // Anything that is not a number means "use the default".
    const defaults = chunkDocument(document, OPTS);
    expect(chunkDocument(document, { ...OPTS, targetTokens: Number.NaN, maxTokens: Infinity })).toEqual(defaults);
    expect(chunkDocument(document, { ...OPTS, overlapTokens: -10 })).toEqual(
      chunkDocument(document, { ...OPTS, overlapTokens: 0 }),
    );
  });
});

describe('chunkDocument: sentences and overlap', () => {
  it('only ever cuts between sentences', () => {
    const chunks = chunkDocument(doc([heading(1, 'Terms'), paragraph(sentences(1, 120))]), OPTS);
    for (const chunk of chunks) {
      const numbers = sentenceNumbers(chunk);
      expect(numbers).toEqual(range(nth(numbers, 0), nth(numbers, -1)));
    }
  });

  it('does not mistake abbreviations, decimals or clause numbers for sentence ends', () => {
    const tricky = [
      'Payment of $1,250.50 is due to Dr. Jones of Acme Inc. within 30 days.',
      'See Sec. 4.2 and Fig. 3 for the fee schedule, e.g. the late fee.',
      'No. 7 Harbour Road is the registered office of the Landlord.',
      '4.2. The Tenant shall insure the Property for its full value.',
    ];
    // A budget so small that every sentence gets a chunk of its own.
    const chunks = chunkDocument(doc([paragraph(tricky.join(' '))]), {
      ...OPTS,
      targetTokens: 20,
      maxTokens: 40,
      overlapTokens: 0,
    });
    expect(chunks.map((chunk) => chunk.content)).toEqual(tricky);
  });

  it('treats a hard-wrapped line as part of its sentence', () => {
    const wrapped = 'The Tenant shall keep the\nProperty clean and tidy.\nThe Landlord shall keep it\nin good repair.';
    const chunks = chunkDocument(doc([paragraph(wrapped)]), { ...OPTS, targetTokens: 12, maxTokens: 40, overlapTokens: 0 });
    expect(chunks.map((chunk) => chunk.content.replace(/\s+/g, ' '))).toEqual([
      'The Tenant shall keep the Property clean and tidy.',
      'The Landlord shall keep it in good repair.',
    ]);
  });

  it('repeats the last whole sentences (at most 50 tokens) at the start of the next chunk', () => {
    const chunks = chunkDocument(doc([heading(1, 'Terms'), paragraph(sentences(1, 120))]), OPTS);
    const numbers = chunks.map(sentenceNumbers);
    for (let i = 1; i < numbers.length; i++) {
      const previous = nth(numbers, i - 1);
      const current = nth(numbers, i);
      const repeated = current.filter((n) => previous.includes(n));
      // The chunk opens with the tail of the previous one …
      expect(repeated.length).toBeGreaterThan(0);
      expect(repeated).toEqual(previous.slice(-repeated.length));
      expect(current.slice(0, repeated.length)).toEqual(repeated);
      // … as many whole sentences as fit in 50 tokens …
      expect(estimateTokens(repeated.map(sentence).join(' '))).toBeLessThanOrEqual(OVERLAP);
      const oneMore = previous.slice(-(repeated.length + 1));
      expect(estimateTokens(oneMore.map(sentence).join(' '))).toBeGreaterThan(OVERLAP);
      // … and then moves on.
      expect(current.length).toBeGreaterThan(repeated.length);
    }
    expect([...new Set(numbers.flat())]).toEqual(range(1, 120));
  });

  it('repeats nothing when the overlap is set to zero', () => {
    const chunks = chunkDocument(doc([paragraph(sentences(1, 120))]), { ...OPTS, overlapTokens: 0 });
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.flatMap(sentenceNumbers)).toEqual(range(1, 120));
  });

  it('does not carry text from one section into the next', () => {
    const chunks = chunkDocument(
      doc([heading(1, 'One'), paragraph(sentences(1, 30)), heading(1, 'Two'), paragraph(sentences(31, 40))]),
      OPTS,
    );
    const one = chunks.filter((chunk) => chunk.sectionPath === 'One');
    const two = chunks.filter((chunk) => chunk.sectionPath === 'Two');
    expect(one.length + two.length).toBe(chunks.length);
    expect([...new Set(one.flatMap(sentenceNumbers))]).toEqual(range(1, 30));
    expect(two.flatMap(sentenceNumbers)).toEqual(range(31, 40));
  });
});

describe('chunkDocument: tiny trailing chunks', () => {
  it('merges a trailing fragment under 60 tokens into the previous chunk of the same section', () => {
    // 21 sentences fill a chunk (368 tokens). The 22nd would otherwise sit in a chunk of its own.
    const chunks = chunkDocument(
      doc([heading(1, 'Terms'), paragraph(sentences(1, 21)), paragraph(sentence(22))]),
      OPTS,
    );
    expect(chunks).toHaveLength(1);
    const chunk = nth(chunks, 0);
    expect(sentenceNumbers(chunk)).toEqual(range(1, 22));
    expect(chunk.tokenCount).toBeGreaterThan(TARGET);
    expect(chunk.tokenCount).toBeLessThanOrEqual(MAX);
  });

  it('keeps a trailing part of 60 tokens or more as a chunk', () => {
    const chunks = chunkDocument(doc([heading(1, 'Terms'), paragraph(sentences(1, 26))]), OPTS);
    expect(chunks).toHaveLength(2);
    expect(nth(sentenceNumbers(nth(chunks, 1)), -1)).toBe(26);
  });

  it('never ends a section with a chunk under 60 tokens when there is a chunk to merge it into', () => {
    for (const count of range(1, 80)) {
      const chunks = chunkDocument(doc([heading(1, 'Terms'), paragraph(sentences(1, count))]), OPTS);
      if (chunks.length > 1) expect(nth(chunks, -1).tokenCount, `${count} sentences`).toBeGreaterThanOrEqual(TINY);
      expect([...new Set(chunks.flatMap(sentenceNumbers))], `${count} sentences`).toEqual(range(1, count));
    }
  });

  it('does not merge a short section into the section before it', () => {
    const chunks = chunkDocument(
      doc([heading(1, 'One'), paragraph(sentences(1, 10)), heading(1, 'Two'), paragraph('A short closing remark.')]),
      OPTS,
    );
    expect(chunks.map((chunk) => [chunk.sectionPath, chunk.content])).toEqual([
      ['One', sentences(1, 10)],
      ['Two', 'A short closing remark.'],
    ]);
  });
});

describe('chunkDocument: headings and section paths', () => {
  it('builds "A > B > C" from the heading stack', () => {
    const chunks = chunkDocument(
      doc([
        heading(1, 'Lease'),
        paragraph('Intro text for the lease.'),
        heading(2, '4. Termination'),
        heading(3, '4.2 Notice'),
        paragraph('Notice must be in writing.'),
        heading(2, '5. Deposit'),
        paragraph('The deposit is $2,400.'),
        heading(1, 'Annex'),
        paragraph('Inventory of the flat.'),
      ]),
      OPTS,
    );
    expect(chunks.map((chunk) => [chunk.sectionPath, chunk.content])).toEqual([
      ['Lease', 'Intro text for the lease.'],
      ['Lease > 4. Termination > 4.2 Notice', 'Notice must be in writing.'],
      ['Lease > 5. Deposit', 'The deposit is $2,400.'],
      ['Annex', 'Inventory of the flat.'],
    ]);
  });

  it('starts a new chunk at every level-1 and level-2 heading, however short the sections are', () => {
    const chunks = chunkDocument(
      doc([
        heading(1, 'Handbook'),
        paragraph('Welcome.'),
        heading(2, 'Leave'),
        paragraph('Twenty days a year.'),
        heading(2, 'Expenses'),
        paragraph('Keep your receipts.'),
        heading(1, 'Contacts'),
        paragraph('Ask the office.'),
      ]),
      OPTS,
    );
    expect(chunks.map((chunk) => [chunk.sectionPath, chunk.content])).toEqual([
      ['Handbook', 'Welcome.'],
      ['Handbook > Leave', 'Twenty days a year.'],
      ['Handbook > Expenses', 'Keep your receipts.'],
      ['Contacts', 'Ask the office.'],
    ]);
  });

  it('lets very short deeper subsections share a chunk, filed under the section they have in common', () => {
    const chunks = chunkDocument(
      doc([
        heading(1, 'Handbook'),
        heading(2, 'Leave'),
        heading(3, 'Annual leave'),
        paragraph('Twenty days a year.'),
        heading(3, 'Sick leave'),
        paragraph('Ten days a year.'),
      ]),
      OPTS,
    );
    expect(chunks).toHaveLength(1);
    const chunk = nth(chunks, 0);
    expect(chunk.sectionPath).toBe('Handbook > Leave');
    // Each subsection heading stays in the text, in front of its own passage.
    const positions = ['Annual leave', 'Twenty days a year.', 'Sick leave', 'Ten days a year.'].map((text) =>
      chunk.content.indexOf(text),
    );
    expect(Math.min(...positions)).toBeGreaterThanOrEqual(0);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('never files a passage under a subsection it does not belong to', () => {
    const chunks = chunkDocument(
      doc([
        heading(1, 'Handbook'),
        heading(2, 'Leave'),
        heading(3, 'Annual leave'),
        paragraph(sentences(1, 15)),
        heading(3, 'Sick leave'),
        paragraph(sentences(16, 30)),
      ]),
      OPTS,
    );
    for (const chunk of chunks) {
      const numbers = sentenceNumbers(chunk);
      if (chunk.sectionPath === 'Handbook > Leave > Annual leave') expect(Math.max(...numbers)).toBeLessThanOrEqual(15);
      else if (chunk.sectionPath === 'Handbook > Leave > Sick leave') expect(Math.min(...numbers)).toBeGreaterThan(15);
      else expect(chunk.sectionPath).toBe('Handbook > Leave');
    }
    expect([...new Set(chunks.flatMap(sentenceNumbers))]).toEqual(range(1, 30));
  });

  it('keeps at most three levels in the path and shows deeper headings in the text', () => {
    const chunks = chunkDocument(
      doc([
        heading(1, 'Alpha'),
        heading(2, 'Bravo'),
        heading(3, 'Charlie'),
        heading(4, 'Delta'),
        paragraph('First deep passage.'),
        heading(5, 'Echo'),
        paragraph('Second deep passage.'),
      ]),
      OPTS,
    );
    for (const chunk of chunks) expect(chunk.sectionPath).toBe('Alpha > Bravo > Charlie');
    const text = chunks.map((chunk) => chunk.content).join('\n\n');
    const positions = ['Delta', 'First deep passage.', 'Echo', 'Second deep passage.'].map((part) => text.indexOf(part));
    expect(Math.min(...positions)).toBeGreaterThanOrEqual(0);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('limits each path level to 80 characters without losing the heading text', () => {
    const first = `Clause 14 ${'covering every obligation of the tenant and of the landlord '.repeat(2)}in full`;
    const second = `Sub-clause 14.1 ${'about repairs, redecoration and the return of the keys '.repeat(2)}at the end`;
    const chunks = chunkDocument(doc([heading(1, first), heading(2, second), paragraph('Body text of the clause.')]), OPTS);
    const body = nth(
      chunks.filter((chunk) => chunk.content.includes('Body text of the clause.')),
      0,
    );
    const levels = body.sectionPath.split(' > ');
    expect(levels).toHaveLength(2);
    for (const level of levels) expect(level.length).toBeLessThanOrEqual(80);
    expect(nth(levels, 0).startsWith('Clause 14 covering every obligation')).toBe(true);
    expect(nth(levels, 1).startsWith('Sub-clause 14.1 about repairs')).toBe(true);
    // The path only has room for the start of each heading: the full text is kept as content.
    const text = chunks.map((chunk) => chunk.content).join('\n\n');
    expect(text).toContain(first);
    expect(text).toContain(second);
  });

  it('writes headings on one line', () => {
    const chunks = chunkDocument(doc([heading(1, '  4.2   Notice\n period '), paragraph('Notice must be in writing.')]), OPTS);
    expect(nth(chunks, 0).sectionPath).toBe('4.2 Notice period');
  });
});

describe('chunkDocument: page ranges', () => {
  it('spans the pages of the blocks in a chunk', () => {
    const chunks = chunkDocument(
      doc([
        heading(1, 'Terms', 2),
        paragraph('Text on the second page.', { page: 2 }),
        paragraph('Text on the third page.', { page: 3 }),
        list(['An item on the fourth page'], { page: 4 }),
      ]),
      OPTS,
    );
    expect(chunks.map((chunk) => [chunk.pageStart, chunk.pageEnd])).toEqual([[2, 4]]);
  });

  it('has no pages for formats without pages', () => {
    const chunks = chunkDocument(doc([heading(1, 'Terms'), paragraph(sentences(1, 60))]), OPTS);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect([chunk.pageStart, chunk.pageEnd]).toEqual([null, null]);
  });

  it('follows the text from chunk to chunk', () => {
    // 30 paragraphs of five sentences, six paragraphs to a page: sentence n is on page ceil(n / 30).
    const paragraphs = range(0, 29).map((i) =>
      paragraph(sentences(i * 5 + 1, i * 5 + 5), { page: 1 + Math.floor(i / 6) }),
    );
    const chunks = chunkDocument(doc([heading(1, 'Terms', 1), ...paragraphs]), OPTS);
    expect(chunks.length).toBeGreaterThan(5);
    for (const chunk of chunks) {
      const pages = sentenceNumbers(chunk).map((n) => Math.ceil(n / 30));
      expect([chunk.pageStart, chunk.pageEnd]).toEqual([Math.min(...pages), Math.max(...pages)]);
    }
    expect(nth(chunks, -1).pageEnd).toBe(5);
  });
});

describe('chunkDocument: OCR flag', () => {
  it('flags the chunks that contain text from OCR, and only those', () => {
    const chunks = chunkDocument(
      doc([
        heading(1, 'Scanned'),
        paragraph('Text recognised from a scanned page.', { ocr: true }),
        heading(1, 'Typed'),
        paragraph('Text from the text layer.'),
        heading(1, 'Mixed'),
        paragraph('A typed sentence comes first.'),
        list(['a scanned item'], { ocr: true }),
      ]),
      OPTS,
    );
    expect(chunks.map((chunk) => [chunk.sectionPath, chunk.flags])).toEqual([
      ['Scanned', { ocr: true }],
      ['Typed', {}],
      ['Mixed', { ocr: true }],
    ]);
  });
});

describe('chunkDocument: lists', () => {
  it('writes list items with their markers', () => {
    const chunks = chunkDocument(
      doc([
        heading(1, 'Rules'),
        paragraph('The following apply:'),
        list(['First item', 'Second  item\nwrapped', 'Third'], { ordered: true }),
        list(['alpha', 'beta']),
      ]),
      OPTS,
    );
    expect(chunks.map((chunk) => chunk.content)).toEqual([
      'The following apply:\n\n1. First item\n2. Second item wrapped\n3. Third\n\n- alpha\n- beta',
    ]);
  });

  it('splits a long list between items and keeps the numbering', () => {
    const item = (n: number): string => `Item ${n} of the inventory: one oak table with four matching chairs in good condition`;
    const chunks = chunkDocument(doc([heading(1, 'Inventory'), list(range(1, 120).map(item), { ordered: true })]), OPTS);
    expect(chunks.length).toBeGreaterThan(3);
    const seen = new Set<number>();
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(TARGET);
      for (const line of chunk.content.split('\n')) {
        const number = Number(/^(\d+)\. /.exec(line)?.[1]);
        expect(line).toBe(`${number}. ${item(number)}`);
        seen.add(number);
      }
    }
    expect([...seen]).toEqual(range(1, 120));
  });

  it('divides a list item only when it cannot fit a chunk by itself', () => {
    const words = range(1, 900).map((n) => `word${n}`);
    const chunks = chunkDocument(doc([list(['A short item', words.join(' '), 'A last item'])]), OPTS);
    for (const chunk of chunks) expect(chunk.tokenCount).toBeLessThanOrEqual(MAX);
    const text = chunks.map((chunk) => chunk.content).join('\n');
    expect(text).toContain('- A short item');
    expect(text).toContain('- A last item');
    const found = new Set(text.match(/word\d+/g));
    expect(found.size).toBe(900);
  });
});
