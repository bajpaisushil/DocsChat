import { describe, expect, it } from 'vitest';
import { findMarkerGroups, stripMarkers } from '../../../src/rag/citations.js';
import { collectNumbers, extractFigures, figureIn } from '../../../src/rag/figures.js';
import { verifyAnswer } from '../../../src/rag/verify.js';
import { chunk, FakeReranker, sources } from './fakes.js';

const SOURCES = sources(
  'The tenant must give 60 days written notice to terminate the lease. Notice must be in writing.',
  'Monthly rent is $1,200, due on the first day of each month. A late fee of 5% applies after 10 days.',
  chunk('| Plan | Price |\n| --- | --- |\n| Gold | $1,499 |\n| Silver | $999 |', {
    kind: 'table',
    documentTitle: 'Price list 2024',
    pageStart: 4,
    pageEnd: 4,
  }),
);

const withReranker = { reranker: new FakeReranker() };
const withoutReranker = { reranker: null };

describe('citation markers', () => {
  it('parses [n], [n, m], [n][m], ranges and "source n"', () => {
    const groups = findMarkerGroups('A [1]. B [2, 3]. C [4][5]. D [1-3]. E [source 6]. F [2020].');
    expect(groups.map((g) => g.numbers)).toEqual([[1], [2, 3], [4], [5], [1, 2, 3], [6]]);
  });

  it('strips markers and the space before them', () => {
    expect(stripMarkers('Rent is $1,200 [2]. Notice [1, 3] applies.\n[4] Next line')).toBe(
      'Rent is $1,200. Notice applies.\nNext line',
    );
  });
});

describe('figures', () => {
  it('normalises currency, separators, percentages and scale words', () => {
    const figures = extractFigures('Pay $5,000 or €1.5 million, 12.50% and 30 days in 2024; 3 options; ₹1,00,000.');
    expect(figures.map((f) => f.raw)).toEqual(['$5,000', '€1.5 million', '12.50%', '30', '2024', '₹1,00,000']);
    expect(figures[0]?.values).toEqual(['5000']);
    expect(figures[1]?.values).toEqual(['1.5', '1500000']);
    expect(figures[2]?.values).toEqual(['12.5']);
    expect(figures[5]?.values).toEqual(['100000']);
  });

  it('matches figures written differently in the source', () => {
    const numbers = collectNumbers('A fee of USD 5000.00 applies for thirty (30) days; budget 1,500,000; rate 3,5 %.');
    for (const raw of ['$5,000', '30 days', '1.5 million', '3.5%', 'thirty']) {
      const [figure] = extractFigures(raw);
      if (figure) expect(figureIn(figure, numbers), raw).toBe(true);
    }
    const [wrong] = extractFigures('$4,000');
    expect(wrong && figureIn(wrong, numbers)).toBe(false);
  });

  it('reads number words and dates in sources', () => {
    const numbers = collectNumbers('Twenty-five employees; due 2024-01-15 or 15.01.2024; five thousand units.');
    for (const v of ['25', '2024', '15', '1', '5000']) expect(numbers.has(v), v).toBe(true);
  });
});

describe('verifyAnswer', () => {
  it('verifies a correctly cited answer', async () => {
    const out = await verifyAnswer(
      'The tenant must give 60 days written notice [1]. Rent is $1,200 per month [2].',
      SOURCES,
      withReranker,
    );
    expect(out.verification).toEqual({ status: 'verified', checkedSentences: 2, flagged: [], notes: [] });
    expect(out.citations.map((c) => c.marker)).toEqual([1, 2]);
  });

  it('flags a wrong number with a helpful detail', async () => {
    const out = await verifyAnswer('Monthly rent is $1,500, due on the first day of each month [2].', SOURCES, withReranker);
    expect(out.verification.status).toBe('partial');
    expect(out.verification.flagged).toEqual([
      {
        text: 'Monthly rent is $1,500, due on the first day of each month.',
        markers: [1],
        flags: ['number_not_in_source'],
        detail: '“$1,500” does not appear in source [1].',
      },
    ]);
  });

  it('reads a thin or no-break space inside a number as a thousands separator', async () => {
    const [training] = sources('We trained the base models for a total of 100,000 steps or 12 hours.');
    for (const space of ['\u202F', '\u00A0', '\u2009']) {
      const out = await verifyAnswer(`The base model was trained for **100${space}000 steps**, about 12 hours [1].`, [training!], withoutReranker);
      expect(out.verification.flagged, JSON.stringify(space)).toEqual([]);
      expect(out.verification.status).toBe('verified');
    }
    // Still a different number when the digits differ.
    const wrong = await verifyAnswer('The base model was trained for 300\u202F000 steps [1].', [training!], withoutReranker);
    expect(wrong.verification.flagged[0]?.flags).toContain('number_not_in_source');
    expect(wrong.verification.flagged[0]?.detail).toContain('“300\u202F000” does not appear in source [1]');
  });

  it('mentions an uncited source that does contain the figure', async () => {
    const out = await verifyAnswer('The Gold plan costs $1,499 per year [1].', SOURCES, withoutReranker);
    const [flag] = out.verification.flagged;
    expect(flag?.flags).toContain('number_not_in_source');
    expect(flag?.detail).toContain('“$1,499” does not appear in source [1]');
    expect(flag?.detail).toContain('“Price list 2024”, p. 4');
  });

  it('renumbers markers by first appearance and returns only cited sources', async () => {
    const out = await verifyAnswer(
      'A late fee of 5% applies after 10 days [2]. Plans start at $999 [3]. Rent is $1,200 [2, 3].',
      SOURCES,
      withReranker,
    );
    expect(out.content).toBe('A late fee of 5% applies after 10 days [1]. Plans start at $999 [2]. Rent is $1,200 [1][2].');
    expect(out.citations.map((c) => [c.marker, c.chunkId])).toEqual([
      [1, SOURCES[1]?.chunkId],
      [2, SOURCES[2]?.chunkId],
    ]);
  });

  it('removes citations to sources that do not exist and flags the sentence', async () => {
    const out = await verifyAnswer('Rent is $1,200 per month [2][7]. Notice is 60 days [9].', SOURCES, withReranker);
    expect(out.content).toBe('Rent is $1,200 per month [1]. Notice is 60 days.');
    expect(out.verification.status).toBe('partial');
    const flags = out.verification.flagged.map((f) => f.flags);
    expect(flags).toEqual([['invalid_citation'], ['invalid_citation', 'uncited']]);
    expect(out.verification.notes).toContain("Removed 2 citations to sources that don't exist.");
  });

  it('flags uncited claims; uncited sentences inherit the next citation in the paragraph', async () => {
    const out = await verifyAnswer(
      'Rent is due on the first day of each month. It is $1,200 [2].\n\nPets are welcome in all apartments.',
      SOURCES,
      withReranker,
    );
    expect(out.verification.checkedSentences).toBe(3);
    expect(out.verification.flagged).toHaveLength(1);
    expect(out.verification.flagged[0]).toMatchObject({ text: 'Pets are welcome in all apartments.', flags: ['uncited'] });
  });

  it('attaches a marker written after the full stop to the sentence before it', async () => {
    const out = await verifyAnswer('The notice period is 60 days. [1] The rent is $1,200 each month. [2]', SOURCES, withReranker);
    expect(out.verification.status).toBe('verified');
  });

  it('flags weak support with the reranker and with word overlap', async () => {
    for (const deps of [withReranker, withoutReranker]) {
      const out = await verifyAnswer('The tenant must give written notice to terminate [3].', SOURCES, deps);
      expect(out.verification.flagged[0]?.flags).toEqual(['weak_support']);
      expect(out.verification.flagged[0]?.detail).toBe("Source [1] doesn't clearly support this statement.");
    }
    const overlap = await verifyAnswer('The tenant must give written notice to terminate [3].', SOURCES, withoutReranker);
    expect(overlap.verification.notes.some((n) => n.includes('word overlap'))).toBe(true);
  });

  it('falls back to word overlap when the reranker fails', async () => {
    const out = await verifyAnswer('The tenant must give 60 days written notice [1].', SOURCES, {
      reranker: new FakeReranker({ fail: true }),
    });
    expect(out.verification.status).toBe('verified');
    expect(out.verification.notes.some((n) => n.includes('word overlap'))).toBe(true);
  });

  it('checks list items and takes citations from a trailing citation line', async () => {
    const out = await verifyAnswer(
      'Here is what the documents say:\n\n- Notice: 60 days [1]\n- Rent: $1,200 [2]\n- Gold plan: $1,499\n\n[3]',
      SOURCES,
      withReranker,
    );
    expect(out.verification).toMatchObject({ status: 'verified', checkedSentences: 3 });
  });

  it('checks table rows against the lead-in citation', async () => {
    const out = await verifyAnswer(
      'The plans cost [3]:\n\n| Plan | Price |\n|---|---|\n| Gold | $1,499 |\n| Silver | $899 |',
      SOURCES,
      withReranker,
    );
    expect(out.content.startsWith('The plans cost [1]:')).toBe(true);
    expect(out.verification.flagged).toEqual([
      {
        text: 'Silver; $899',
        markers: [1],
        flags: ['number_not_in_source'],
        detail: '“$899” does not appear in source [1].',
      },
    ]);
  });

  it('skips non-claims: headings, questions, lead-ins, short or meta sentences, absence statements', async () => {
    const out = await verifyAnswer(
      [
        '## Summary',
        '',
        "Here's what I found:",
        '',
        'Rent is $1,200 per month [2]. Is that all? Yes.',
        '',
        "The documents don't mention a parking fee.",
      ].join('\n'),
      SOURCES,
      withReranker,
    );
    expect(out.verification).toMatchObject({ status: 'verified', checkedSentences: 1, flagged: [] });
  });

  it('is unverified when a substantive answer has no valid citations', async () => {
    const out = await verifyAnswer('The rent is $1,200 and notice is 60 days.', SOURCES, withReranker);
    expect(out.verification.status).toBe('unverified');
    expect(out.citations).toEqual([]);
    expect(out.verification.flagged[0]?.flags).toEqual(['uncited']);
  });

  it('treats an uncited "the documents don\'t say" answer as not found', async () => {
    const out = await verifyAnswer("The lease doesn't mention whether pets are allowed.", SOURCES, withReranker);
    expect(out.verification.status).toBe('not_found');
  });

  it('handles the NOT_FOUND sentinel and scrubs it from the middle of an answer', async () => {
    const notFound = await verifyAnswer('NOT_FOUND: The documents do not mention parking [2].', SOURCES, withReranker);
    expect(notFound).toEqual({
      content: 'The documents do not mention parking.',
      citations: [],
      verification: { status: 'not_found', checkedSentences: 0, flagged: [], notes: [] },
    });
    const mixed = await verifyAnswer('Rent is $1,200 [2].\n\nNOT_FOUND: Parking is not covered.', SOURCES, withReranker);
    expect(mixed.content).toBe('Rent is $1,200 [1].\n\nParking is not covered.');
  });

  it('does not treat bracketed years as markers, and ignores code blocks', async () => {
    const out = await verifyAnswer(
      'Rent is $1,200 under the 2024 schedule [2].\n\n```\nvalue = 12345\n```',
      sources(chunk('Monthly rent is $1,200 (2024 schedule [2020] amended).')),
      withReranker,
    );
    // [2] does not exist (one source): removed, and the sentence is left without a citation.
    expect(out.verification.flagged.map((f) => f.flags)).toEqual([['invalid_citation', 'uncited']]);
    const kept = await verifyAnswer('Rent follows the Act [2020] [1].', sources(chunk('Rent follows the Act [2020].')), withReranker);
    expect(kept.content).toBe('Rent follows the Act [2020] [1].');
  });
});
