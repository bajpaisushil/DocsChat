import { describe, expect, it } from 'vitest';
import { CHUNK_DEFAULTS, chunkDocument, estimateTokens } from '../../../src/ingest/chunker.js';
import type { ParsedDocument } from '../../../src/ingest/types.js';
import { RETRIEVAL_TUNING } from '../../../src/rag/retrieve.js';
import {
  MAX_OVERLAP_SHARE,
  RAG_DEFAULTS,
  RAG_LIMITS,
  chunkOptionsFor,
  maxOverlapFor,
  normalizeRagValues,
  ragSettingsSchema,
} from '../../../src/settings/rag-settings.js';

const KEYS = ['chunkTokens', 'chunkOverlapTokens', 'passagesPerAnswer', 'searchDepth'] as const;

describe('search settings: defaults and limits', () => {
  it('takes its defaults from the chunker and the retrieval tuning, so they cannot drift', () => {
    expect(RAG_DEFAULTS).toEqual({
      chunkTokens: CHUNK_DEFAULTS.targetTokens,
      chunkOverlapTokens: CHUNK_DEFAULTS.overlapTokens,
      passagesPerAnswer: RETRIEVAL_TUNING.topK,
      searchDepth: RETRIEVAL_TUNING.fusedLimit,
    });
  });

  it('keeps every default inside its limits and on a slider step', () => {
    for (const key of KEYS) {
      const { min, max, step } = RAG_LIMITS[key];
      expect(RAG_DEFAULTS[key]).toBeGreaterThanOrEqual(min);
      expect(RAG_DEFAULTS[key]).toBeLessThanOrEqual(max);
      expect((RAG_DEFAULTS[key] - min) % step).toBe(0);
      expect((max - min) % step).toBe(0);
    }
    expect(ragSettingsSchema.parse({ ...RAG_DEFAULTS })).toEqual(RAG_DEFAULTS);
  });

  it('never lets a passage outgrow what the embedding model reads, or search deeper than it fetches', () => {
    // bge-small reads at most 512 tokens; a longer passage would be embedded only in part.
    expect(RAG_LIMITS.chunkTokens.max).toBeLessThanOrEqual(512);
    expect(RAG_LIMITS.searchDepth.max).toBeLessThanOrEqual(RETRIEVAL_TUNING.vectorLimit);
    // The model can always be given as many passages as the user asks for.
    expect(RAG_LIMITS.passagesPerAnswer.max).toBeLessThanOrEqual(RAG_LIMITS.searchDepth.min);
  });
});

describe('search settings: validation', () => {
  const valid = { chunkTokens: 260, chunkOverlapTokens: 40, passagesPerAnswer: 8, searchDepth: 32 };

  it('accepts whole numbers inside the limits (off-step values too) and drops unknown fields', () => {
    expect(ragSettingsSchema.parse(valid)).toEqual(valid);
    expect(ragSettingsSchema.parse({ ...valid, chunkTokens: 263, searchDepth: 13 })).toMatchObject({
      chunkTokens: 263,
      searchDepth: 13,
    });
    expect(ragSettingsSchema.parse({ ...valid, relevanceThreshold: -99 })).toEqual(valid);
  });

  it.each([
    ['a passage size below the minimum', { chunkTokens: RAG_LIMITS.chunkTokens.min - 1, chunkOverlapTokens: 0 }],
    ['a passage size above the maximum', { chunkTokens: RAG_LIMITS.chunkTokens.max + 1 }],
    ['a fractional passage size', { chunkTokens: 300.5 }],
    ['a negative overlap', { chunkOverlapTokens: -10 }],
    ['an overlap above the maximum', { chunkTokens: 500, chunkOverlapTokens: RAG_LIMITS.chunkOverlapTokens.max + 10 }],
    ['too few passages', { passagesPerAnswer: RAG_LIMITS.passagesPerAnswer.min - 1 }],
    ['too many passages', { passagesPerAnswer: RAG_LIMITS.passagesPerAnswer.max + 1 }],
    ['a search depth below the minimum', { searchDepth: RAG_LIMITS.searchDepth.min - 1 }],
    ['a search depth above the maximum', { searchDepth: RAG_LIMITS.searchDepth.max + 1 }],
    ['a number sent as text', { chunkTokens: '300' }],
    ['a missing value', { searchDepth: undefined }],
    ['NaN', { passagesPerAnswer: Number.NaN }],
  ])('rejects %s', (_name, change) => {
    expect(ragSettingsSchema.safeParse({ ...valid, ...change }).success).toBe(false);
  });

  it('rejects an overlap larger than half of the passage size, naming the field and the most allowed', () => {
    const result = ragSettingsSchema.safeParse({ ...valid, chunkTokens: 200, chunkOverlapTokens: 110 });
    expect(result.success).toBe(false);
    const issue = result.error?.issues[0];
    expect(issue?.path).toEqual(['chunkOverlapTokens']);
    expect(issue?.message).toContain('at most half of the passage size (100');
    // Exactly half is allowed.
    expect(ragSettingsSchema.safeParse({ ...valid, chunkTokens: 200, chunkOverlapTokens: 100 }).success).toBe(true);
    expect(MAX_OVERLAP_SHARE).toBe(0.5);
    expect(maxOverlapFor(250)).toBe(125);
    expect(maxOverlapFor(155)).toBe(77);
  });
});

describe('search settings: stored values are brought inside the current limits', () => {
  it('clamps each value and re-applies the overlap rule', () => {
    expect(normalizeRagValues({ chunkTokens: 5000, chunkOverlapTokens: 900, passagesPerAnswer: 99, searchDepth: 500 })).toEqual({
      chunkTokens: RAG_LIMITS.chunkTokens.max,
      chunkOverlapTokens: RAG_LIMITS.chunkOverlapTokens.max,
      passagesPerAnswer: RAG_LIMITS.passagesPerAnswer.max,
      searchDepth: RAG_LIMITS.searchDepth.max,
    });
    expect(normalizeRagValues({ chunkTokens: 1, chunkOverlapTokens: 60, passagesPerAnswer: 0, searchDepth: -4 })).toEqual({
      chunkTokens: RAG_LIMITS.chunkTokens.min,
      chunkOverlapTokens: Math.min(60, maxOverlapFor(RAG_LIMITS.chunkTokens.min)),
      passagesPerAnswer: RAG_LIMITS.passagesPerAnswer.min,
      searchDepth: RAG_LIMITS.searchDepth.min,
    });
    expect(normalizeRagValues({ chunkTokens: 160, chunkOverlapTokens: 150, passagesPerAnswer: 6, searchDepth: 24 }).chunkOverlapTokens).toBe(80);
  });

  it('falls back to the default for a value that is not a number at all', () => {
    const odd = normalizeRagValues({
      chunkTokens: Number.NaN,
      chunkOverlapTokens: Number.POSITIVE_INFINITY,
      passagesPerAnswer: Number.NaN,
      searchDepth: Number.NaN,
    });
    expect(odd).toEqual({ ...RAG_DEFAULTS, chunkOverlapTokens: RAG_DEFAULTS.chunkOverlapTokens });
  });

  it('leaves valid values exactly as they are', () => {
    const custom = { chunkTokens: 263, chunkOverlapTokens: 31, passagesPerAnswer: 9, searchDepth: 37 };
    expect(normalizeRagValues(custom)).toEqual(custom);
    expect(normalizeRagValues({ ...RAG_DEFAULTS })).toEqual(RAG_DEFAULTS);
  });
});

describe('search settings: what the chunker is given', () => {
  it('gives the defaults exactly the sizes the chunker uses on its own', () => {
    expect(chunkOptionsFor(RAG_DEFAULTS)).toEqual({
      targetTokens: CHUNK_DEFAULTS.targetTokens,
      maxTokens: CHUNK_DEFAULTS.maxTokens,
      overlapTokens: CHUNK_DEFAULTS.overlapTokens,
    });
  });

  it('scales the hard maximum with the passage size but never above the default maximum', () => {
    expect(chunkOptionsFor({ chunkTokens: 190, chunkOverlapTokens: 20 })).toEqual({
      targetTokens: 190,
      maxTokens: 300,
      overlapTokens: 20,
    });
    for (let size = RAG_LIMITS.chunkTokens.min; size <= RAG_LIMITS.chunkTokens.max; size += RAG_LIMITS.chunkTokens.step) {
      const options = chunkOptionsFor({ chunkTokens: size, chunkOverlapTokens: 0 });
      expect(options.maxTokens).toBeGreaterThanOrEqual(options.targetTokens);
      expect(options.maxTokens).toBeLessThanOrEqual(CHUNK_DEFAULTS.maxTokens);
    }
  });

  it('really changes how a document is split: smaller passages, more of them, within the hard maximum', () => {
    const sentence = 'The supplier shall deliver the goods within thirty days of the purchase order date. ';
    const doc: ParsedDocument = {
      title: 'Supply agreement',
      pageCount: null,
      blocks: Array.from({ length: 40 }, (_, i) => ({
        type: 'paragraph' as const,
        text: `Clause ${i + 1}. ${sentence.repeat(4)}`.trim(),
        page: null,
      })),
      warnings: [],
      stats: { chars: 0, ocrPages: [], unreadablePages: [], tables: 0 },
    };
    const byDefault = chunkDocument(doc, { docTitle: 'Supply agreement', ...chunkOptionsFor(RAG_DEFAULTS) });
    const implicit = chunkDocument(doc, { docTitle: 'Supply agreement' });
    expect(byDefault.map((c) => c.content)).toEqual(implicit.map((c) => c.content));

    const small = chunkOptionsFor({ chunkTokens: 150, chunkOverlapTokens: 0 });
    const smaller = chunkDocument(doc, { docTitle: 'Supply agreement', ...small });
    expect(smaller.length).toBeGreaterThan(byDefault.length);
    expect(Math.max(...smaller.map((c) => estimateTokens(c.content)))).toBeLessThanOrEqual(small.maxTokens);
    expect(Math.max(...byDefault.map((c) => estimateTokens(c.content)))).toBeLessThanOrEqual(CHUNK_DEFAULTS.maxTokens);

    // Overlap repeats the end of one passage at the start of the next.
    const overlapped = chunkDocument(doc, {
      docTitle: 'Supply agreement',
      ...chunkOptionsFor({ chunkTokens: 150, chunkOverlapTokens: 60 }),
    });
    const total = (chunks: Array<{ content: string }>) => chunks.reduce((sum, c) => sum + c.content.length, 0);
    expect(total(overlapped)).toBeGreaterThan(total(smaller));
  });

  it('keeps every passage within the hard maximum for every allowed size and overlap', () => {
    // Prose, a 60-row table and a 900-word run without a sentence break: the awkward cases.
    const sentence = 'The supplier shall deliver the goods within thirty days and notify the buyer in writing. ';
    const doc: ParsedDocument = {
      title: 'Sweep',
      pageCount: 1,
      blocks: [
        { type: 'heading', level: 1, text: 'Terms', page: 1 },
        ...Array.from({ length: 12 }, (_, i) => ({
          type: 'paragraph' as const,
          text: `Clause ${i + 1}. ${sentence.repeat(1 + (i % 7))}`.trim(),
          page: 1,
        })),
        {
          type: 'table',
          header: ['Item', 'Unit price', 'Quantity', 'Notes'],
          rows: Array.from({ length: 60 }, (_, r) => [`Item ${r}`, `$${r * 13}`, String(r * 3), 'Delivered within thirty days']),
          caption: 'Table 1: Prices',
          page: 1,
        },
        { type: 'paragraph', text: Array.from({ length: 900 }, (_, w) => `word${w}`).join(' '), page: 1 },
      ],
      warnings: [],
      stats: { chars: 0, ocrPages: [], unreadablePages: [], tables: 1 },
    };
    const { min, max } = RAG_LIMITS.chunkTokens;
    for (let size = min; size <= max; size += 50) {
      for (const overlap of [0, Math.min(RAG_LIMITS.chunkOverlapTokens.max, maxOverlapFor(size))]) {
        const options = chunkOptionsFor({ chunkTokens: size, chunkOverlapTokens: overlap });
        const chunks = chunkDocument(doc, { docTitle: 'Sweep', ...options });
        const largest = Math.max(...chunks.map((c) => estimateTokens(c.content)));
        expect(chunks.length, `size ${size}, overlap ${overlap}`).toBeGreaterThan(3);
        expect(largest, `size ${size}, overlap ${overlap}`).toBeLessThanOrEqual(options.maxTokens);
        // Nothing is lost: the last word of the long run and the last table row are still there.
        expect(chunks.some((c) => c.content.includes('word899'))).toBe(true);
        expect(chunks.some((c) => c.content.includes('Item 59'))).toBe(true);
      }
    }
  });
});
