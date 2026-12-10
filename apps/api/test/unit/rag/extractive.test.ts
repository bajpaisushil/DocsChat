import { describe, expect, it } from 'vitest';
import { EXTRACTIVE_HEADER, extractiveAnswer } from '../../../src/rag/extractive.js';
import { chunk, FakeReranker, sources } from './fakes.js';

const NOTICE = chunk(
  'This agreement starts on 1 May 2024. The tenant must give 60 days written notice to terminate the lease. ' +
    'Notice must be delivered by post. The landlord may inspect the property twice a year.',
);
const TABLE = chunk('Table: Fees (rows 1–3 of 3)\n| Plan | Price |\n| --- | --- |\n| Gold | $1,499 |\n| Silver | $999 |\n| Bronze | $499 [3] |', {
  kind: 'table',
});
const RENT = chunk('Monthly rent is $1,200. Rent is due on the first day of each month.');
const PETS = chunk('Pets are allowed with written approval.');

describe('extractiveAnswer', () => {
  it('quotes the most relevant sentences of the top 3 passages, each ending with its citation', async () => {
    for (const reranker of [new FakeReranker(), null]) {
      const out = await extractiveAnswer(
        'How much written notice must the tenant give to terminate the lease?',
        sources(NOTICE, RENT, PETS, chunk('Fourth passage is never used.')),
        { reranker },
      );
      const [header, ...blocks] = out.content.split('\n\n');
      expect(header).toBe(EXTRACTIVE_HEADER);
      expect(blocks).toHaveLength(3);
      expect(blocks[0]).toContain('The tenant must give 60 days written notice to terminate the lease.');
      expect(blocks[0]).not.toContain('inspect the property');
      for (const [i, block] of blocks.entries()) {
        expect(block.startsWith('> ')).toBe(true);
        expect(block.endsWith(`[${i + 1}]`)).toBe(true);
      }
      expect(out.citations.map((c) => [c.marker, c.chunkId])).toEqual([
        [1, NOTICE.chunkId],
        [2, RENT.chunkId],
        [3, PETS.chunkId],
      ]);
      expect(out.content).not.toContain('Fourth passage');
    }
  });

  it('quotes table rows as "Header: value" lines and neutralises bracketed numbers', async () => {
    const gold = await extractiveAnswer('What does the Gold plan cost?', sources(TABLE), { reranker: new FakeReranker() });
    expect(gold.content.split('\n\n')[1]).toBe('> - Plan: Gold; Price: $1,499 [1]');
    // "[3]" inside the quoted row must not turn into a citation chip.
    const bronze = await extractiveAnswer('What does the Bronze plan cost?', sources(TABLE), { reranker: new FakeReranker() });
    expect(bronze.content.split('\n\n')[1]).toBe('> - Plan: Bronze; Price: $499 \\[3\\] [1]');
    expect(bronze.content).not.toMatch(/(?<!\\)\[3\]/);
  });

  it('renumbers citations when a passage has nothing to quote', async () => {
    const out = await extractiveAnswer('notice', sources(chunk('   '), NOTICE), { reranker: null });
    expect(out.citations).toHaveLength(1);
    expect(out.citations[0]).toMatchObject({ marker: 1, chunkId: NOTICE.chunkId });
    expect(out.content.endsWith('[1]')).toBe(true);
  });

  it('works when the reranker fails', async () => {
    const out = await extractiveAnswer('rent due', sources(RENT), { reranker: new FakeReranker({ fail: true }) });
    expect(out.content).toContain('Rent is due on the first day of each month.');
  });

  it('says so when there is nothing to quote', async () => {
    const out = await extractiveAnswer('anything', [], { reranker: null });
    expect(out.citations).toEqual([]);
    expect(out.content).toContain("couldn't reach an AI model");
  });
});
