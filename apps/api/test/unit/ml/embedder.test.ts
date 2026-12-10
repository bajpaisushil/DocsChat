import { beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { config } from '../../../src/config.js';
import {
  BGE_QUERY_PREFIX,
  createLocalEmbedder,
  embeddingProfile,
  l2Normalize,
  poolTokens,
} from '../../../src/ml/embedder.js';
import { encodeSequence, loadTransformers, MAX_SEQUENCE_TOKENS } from '../../../src/ml/runtime.js';
import { EMBEDDING_DIMENSIONS, cosineSimilarity } from '../../../src/ml/types.js';

function norm(v: Float32Array): number {
  let sum = 0;
  for (const x of v) sum += x * x;
  return Math.sqrt(sum);
}

describe('embedding helpers', () => {
  it('uses [CLS] pooling and the retrieval instruction for BGE models', () => {
    expect(embeddingProfile('Xenova/bge-small-en-v1.5')).toEqual({ pooling: 'cls', queryPrefix: BGE_QUERY_PREFIX });
    expect(embeddingProfile('BAAI/bge-base-en-v1.5').pooling).toBe('cls');
    expect(embeddingProfile('Xenova/all-MiniLM-L6-v2')).toEqual({ pooling: 'mean', queryPrefix: '' });
  });

  it('pools token states into one vector', () => {
    // 3 tokens x 2 dims
    const states = Float32Array.from([1, 2, 3, 4, 5, 9]);
    expect(Array.from(poolTokens(states, 3, 2, 'cls'))).toEqual([1, 2]);
    expect(Array.from(poolTokens(states, 3, 2, 'mean'))).toEqual([3, 5]);
    // The result is a copy, not a view of the model output.
    const pooled = poolTokens(states, 3, 2, 'cls');
    pooled[0] = 99;
    expect(states[0]).toBe(1);
  });

  it('normalises to unit length and rejects unusable vectors', () => {
    const v = l2Normalize(Float32Array.from([3, 4]));
    expect(v[0]).toBeCloseTo(0.6, 6);
    expect(v[1]).toBeCloseTo(0.8, 6);
    expect(() => l2Normalize(new Float32Array(4))).toThrow(/unusable/);
    expect(() => l2Normalize(Float32Array.from([1, Number.NaN]))).toThrow(/unusable/);
  });
});

/* Real model. The first run downloads it into MODEL_CACHE_DIR; without it (offline and not cached)
 * these tests are skipped rather than failed. */
describe('local embedder (real model)', () => {
  const embedder = createLocalEmbedder(config.EMBEDDING_MODEL);
  let unavailable: string | null = null;

  beforeAll(async () => {
    try {
      await embedder.warmup();
    } catch (err) {
      unavailable = err instanceof Error ? err.message : 'unknown error';
    }
  }, 300_000);

  const needsModel = (ctx: TestContext): void => {
    if (unavailable) ctx.skip(`embedding model unavailable: ${unavailable}`);
  };

  const PASSAGES = [
    'Employees accrue 1.5 days of paid annual leave per month, up to 18 days per year.',
    'Invoices are payable within 45 days of the invoice date; late payments accrue 1.5% interest per month.',
    'Either party may terminate this agreement by giving ninety days written notice to the other party.',
    'The warranty covers defects in materials and workmanship for 24 months from the date of delivery.',
    'Quarterly revenue rose 12% to $48.2 million, driven by growth in the enterprise segment.',
  ];

  it('reports its identity and readiness', (ctx) => {
    needsModel(ctx);
    expect(embedder.id).toBe(config.EMBEDDING_MODEL);
    expect(embedder.dimensions).toBe(EMBEDDING_DIMENSIONS);
    expect(embedder.isReady()).toBe(true);
    expect(createLocalEmbedder(config.EMBEDDING_MODEL).isReady()).toBe(false);
  });

  it('returns one 384-dimensional unit vector per text, in input order', async (ctx) => {
    needsModel(ctx);
    const vectors = await embedder.embedDocuments(PASSAGES);
    expect(vectors).toHaveLength(PASSAGES.length);
    for (const v of vectors) {
      expect(v).toBeInstanceOf(Float32Array);
      expect(v).toHaveLength(384);
      expect(v.every((x) => Number.isFinite(x))).toBe(true);
      expect(norm(v)).toBeCloseTo(1, 5);
    }
    const reversed = await embedder.embedDocuments([...PASSAGES].reverse());
    expect(Array.from(reversed[0] ?? [])).toEqual(Array.from(vectors[4] ?? []));
    expect(Array.from(reversed[4] ?? [])).toEqual(Array.from(vectors[0] ?? []));
  });

  it('is deterministic and independent of the other texts in the call', async (ctx) => {
    needsModel(ctx);
    const [first] = await embedder.embedDocuments(PASSAGES);
    const [again] = await embedder.embedDocuments(PASSAGES);
    const [alone] = await embedder.embedDocuments([PASSAGES[0] ?? '']);
    expect(Array.from(again ?? [])).toEqual(Array.from(first ?? []));
    expect(Array.from(alone ?? [])).toEqual(Array.from(first ?? []));
  });

  it('places a paraphrase closer than an unrelated sentence', async (ctx) => {
    needsModel(ctx);
    const [a, paraphrase, unrelated] = await embedder.embedDocuments([
      'The supplier must deliver the goods within 30 days of the order.',
      'Goods have to be shipped by the vendor no later than thirty days after ordering.',
      'The recipe calls for two cups of flour and a pinch of salt.',
    ]);
    if (!a || !paraphrase || !unrelated) throw new Error('missing vectors');
    const close = cosineSimilarity(a, paraphrase);
    const far = cosineSimilarity(a, unrelated);
    expect(close).toBeGreaterThan(0.75);
    expect(far).toBeLessThan(0.6);
    expect(close - far).toBeGreaterThan(0.2);
  });

  it('retrieves the right passage for each question', async (ctx) => {
    needsModel(ctx);
    const questions = [
      'How much vacation time do staff get?',
      'What happens if a customer pays late?',
      'How can the contract be ended?',
      'How long is the product guaranteed against defects?',
      'What was the revenue growth last quarter?',
    ];
    const passageVectors = await embedder.embedDocuments(PASSAGES);
    for (const [expected, question] of questions.entries()) {
      const q = await embedder.embedQuery(question);
      const scores = passageVectors.map((p) => cosineSimilarity(q, p));
      const best = scores.indexOf(Math.max(...scores));
      expect(best, `"${question}" → ${scores.map((s) => s.toFixed(2)).join(', ')}`).toBe(expected);
      const runnerUp = Math.max(...scores.filter((_, i) => i !== expected));
      expect((scores[expected] ?? 0) - runnerUp).toBeGreaterThan(0.05);
    }
  });

  it('adds the retrieval instruction to queries only', async (ctx) => {
    needsModel(ctx);
    const question = 'How can the contract be ended?';
    const query = await embedder.embedQuery(question);
    const [asDocument, prefixed] = await embedder.embedDocuments([question, BGE_QUERY_PREFIX + question]);
    expect(norm(query)).toBeCloseTo(1, 5);
    expect(Array.from(query)).toEqual(Array.from(prefixed ?? []));
    expect(Array.from(query)).not.toEqual(Array.from(asDocument ?? []));
  });

  it('handles empty input', async (ctx) => {
    needsModel(ctx);
    expect(await embedder.embedDocuments([])).toEqual([]);
    const vectors = await embedder.embedDocuments(['', '   ']);
    expect(vectors).toHaveLength(2);
    for (const v of vectors) expect(norm(v)).toBeCloseTo(1, 5);
    const query = await embedder.embedQuery('');
    expect(query).toHaveLength(384);
    expect(norm(query)).toBeCloseTo(1, 5);
  });

  it('truncates long text to the 512-token window and keeps the closing [SEP]', async (ctx) => {
    needsModel(ctx);
    const long = Array.from({ length: 120 }, (_, i) => `Clause ${i + 1} sets out the payment terms.`).join(' ');
    const lib = await loadTransformers();
    const tokenizer = await lib.AutoTokenizer.from_pretrained(config.EMBEDDING_MODEL);
    const ids = Array.from(encodeSequence(lib, tokenizer, long).input_ids?.data ?? [], Number);
    expect(ids).toHaveLength(MAX_SEQUENCE_TOKENS);
    expect(ids[0]).toBe(101); // [CLS]
    expect(ids.at(-1)).toBe(tokenizer.sep_token_id);
    expect(tokenizer.sep_token_id).toBe(102);

    // Whatever lies beyond the window cannot change the vector.
    const [a, b] = await embedder.embedDocuments([long, `${long} This sentence is past the window.`]);
    expect(norm(a ?? new Float32Array(1))).toBeCloseTo(1, 5);
    expect(Array.from(a ?? [])).toEqual(Array.from(b ?? []));
  });

  it('reports progress every batchSize texts and at the end', async (ctx) => {
    needsModel(ctx);
    const calls: Array<[number, number]> = [];
    await embedder.embedDocuments(PASSAGES, { batchSize: 2, onProgress: (done, total) => calls.push([done, total]) });
    expect(calls).toEqual([
      [2, 5],
      [4, 5],
      [5, 5],
    ]);
  });

  it('rejects immediately when the signal is already aborted', async (ctx) => {
    needsModel(ctx);
    const calls: number[] = [];
    const promise = embedder.embedDocuments(PASSAGES, {
      signal: AbortSignal.abort(),
      onProgress: (done) => calls.push(done),
    });
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toEqual([]);
  });

  it('stops between texts when the signal aborts mid-way', async (ctx) => {
    needsModel(ctx);
    const controller = new AbortController();
    const reason = new Error('document deleted');
    const calls: number[] = [];
    const texts = Array.from({ length: 40 }, (_, i) => `Passage number ${i} about delivery schedules.`);
    const promise = embedder.embedDocuments(texts, {
      batchSize: 1,
      signal: controller.signal,
      onProgress: (done) => {
        calls.push(done);
        if (done === 3) controller.abort(reason);
      },
    });
    await expect(promise).rejects.toBe(reason);
    expect(calls).toEqual([1, 2, 3]);
    // The queue is free again afterwards.
    expect(await embedder.embedQuery('still working?')).toHaveLength(384);
  });
});
