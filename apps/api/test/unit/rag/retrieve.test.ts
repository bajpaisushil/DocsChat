import { describe, expect, it } from 'vitest';
import type { TenantTx } from '../../../src/db/pool.js';
import {
  RETRIEVAL_TUNING,
  assessConfidence,
  buildKeywordQuery,
  keywordTerms,
  reciprocalRankFusion,
  retrieve,
  selectDistinct,
} from '../../../src/rag/retrieve.js';
import { FakeEmbedder, FakeReranker } from './fakes.js';

describe('buildKeywordQuery', () => {
  it('keeps content words, drops stop words and question noise', () => {
    expect(buildKeywordQuery('What does the document say about the notice period?')).toBe("'notice' | 'period'");
  });

  it('keeps numbers, decimals and codes; adds the signed form Postgres indexes after a hyphen', () => {
    const terms = keywordTerms('Is the fee $5,000 or 3.5% under ISO-9001 for SKU123?');
    expect(terms).toEqual(['fee', '5', '000', '3.5', 'iso', '9001', '-9001', 'sku123']);
  });

  it('sanitises anything that could break to_tsquery', () => {
    const query = buildKeywordQuery("notice') | !(x & y):* <-> 'z' \\ period") ?? '';
    // Every term is a quoted run of letters/digits.
    for (const term of query.split(' | ')) expect(term).toMatch(/^'-?[\p{L}\p{N}.]+'$/u);
    expect(query).toContain("'notice'");
    expect(query).toContain("'period'");
  });

  it('returns null when nothing searchable is left', () => {
    expect(buildKeywordQuery('What is it?')).toBeNull();
    expect(buildKeywordQuery('   ')).toBeNull();
  });

  it('keeps non-English words and de-duplicates, capped', () => {
    expect(keywordTerms('Kündigungsfrist kündigungsfrist café')).toEqual(['kündigungsfrist', 'café']);
    const many = Array.from({ length: 60 }, (_, i) => `term${i}`).join(' ');
    expect(keywordTerms(many)).toHaveLength(RETRIEVAL_TUNING.maxKeywordTerms);
  });
});

describe('reciprocalRankFusion', () => {
  it('sums 1/(k + rank) across rankings', () => {
    const fused = reciprocalRankFusion([
      ['a', 'b', 'c'],
      ['c', 'a'],
    ]);
    expect(fused.map((f) => f.id)).toEqual(['a', 'c', 'b']);
    expect(fused[0]?.score).toBeCloseTo(1 / 61 + 1 / 62, 10);
    expect(fused[1]?.score).toBeCloseTo(1 / 63 + 1 / 61, 10);
    expect(fused[2]?.score).toBeCloseTo(1 / 62, 10);
  });

  it('breaks ties by best single rank, then first appearance; ignores duplicates within a ranking', () => {
    const fused = reciprocalRankFusion([
      ['x', 'y', 'x'],
      ['y', 'x'],
    ]);
    // x: 1/61 + 1/62, y: 1/62 + 1/61 → tie; both have best rank 1 → first appearance wins.
    expect(fused.map((f) => f.id)).toEqual(['x', 'y']);
    expect(reciprocalRankFusion([[], []])).toEqual([]);
  });

  it('honours a custom k', () => {
    expect(reciprocalRankFusion([['a']], 0)[0]?.score).toBe(1);
  });
});

describe('selectDistinct', () => {
  const base = 'The tenant must give sixty days written notice before the end of the lease term to the landlord.';
  it('drops a neighbouring chunk of the same version with ≥ 80% overlap', () => {
    const items = [
      { id: 'a', versionId: 'v1', chunkIndex: 3, content: base },
      { id: 'b', versionId: 'v1', chunkIndex: 4, content: `${base} Extra words.` },
      { id: 'c', versionId: 'v2', chunkIndex: 4, content: base },
      { id: 'd', versionId: 'v1', chunkIndex: 9, content: base },
    ];
    expect(selectDistinct(items, 6).map((i) => i.id)).toEqual(['a', 'c', 'd']);
  });

  it('keeps neighbours that are genuinely different and stops at the limit', () => {
    const items = [
      { id: 'a', versionId: 'v1', chunkIndex: 1, content: 'Rent is due on the first day of each month.' },
      { id: 'b', versionId: 'v1', chunkIndex: 2, content: 'Pets require written approval from the landlord.' },
      { id: 'c', versionId: 'v1', chunkIndex: 3, content: 'Parking is not included.' },
    ];
    expect(selectDistinct(items, 2).map((i) => i.id)).toEqual(['a', 'b']);
  });
});

describe('assessConfidence', () => {
  it('none without candidates', () => {
    expect(assessConfidence({ candidateCount: 0, bestRerank: 9, bestCosine: 0.9 })).toBe('none');
  });

  it('with a reranker: none only when both rerank and cosine are low', () => {
    expect(assessConfidence({ candidateCount: 3, bestRerank: -7, bestCosine: 0.4 })).toBe('none');
    expect(assessConfidence({ candidateCount: 3, bestRerank: -7, bestCosine: null })).toBe('none');
    expect(assessConfidence({ candidateCount: 3, bestRerank: -7, bestCosine: 0.6 })).toBe('low');
    expect(assessConfidence({ candidateCount: 3, bestRerank: -3, bestCosine: 0.2 })).toBe('low');
    expect(assessConfidence({ candidateCount: 3, bestRerank: 0, bestCosine: 0.2 })).toBe('medium');
    expect(assessConfidence({ candidateCount: 3, bestRerank: 2, bestCosine: 0.2 })).toBe('high');
  });

  it('without a reranker: cosine bands', () => {
    expect(assessConfidence({ candidateCount: 3, bestRerank: null, bestCosine: 0.44 })).toBe('none');
    expect(assessConfidence({ candidateCount: 3, bestRerank: null, bestCosine: 0.5 })).toBe('low');
    expect(assessConfidence({ candidateCount: 3, bestRerank: null, bestCosine: 0.6 })).toBe('medium');
    expect(assessConfidence({ candidateCount: 3, bestRerank: null, bestCosine: 0.7 })).toBe('high');
  });

  it('keyword hits with neither model are low (the LLM decides)', () => {
    expect(assessConfidence({ candidateCount: 2, bestRerank: null, bestCosine: null })).toBe('low');
  });

  it('reads thresholds at call time so evaluations can tune them', () => {
    const saved = RETRIEVAL_TUNING.gate.cosineNone;
    try {
      RETRIEVAL_TUNING.gate.cosineNone = 0.6;
      expect(assessConfidence({ candidateCount: 1, bestRerank: null, bestCosine: 0.55 })).toBe('none');
    } finally {
      RETRIEVAL_TUNING.gate.cosineNone = saved;
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * retrieve() against a fake transaction (the SQL itself is covered by test/integration/rag)
 * ---------------------------------------------------------------------------------------------- */

interface Row {
  id: string;
  document_id: string;
  version_id: string;
  chunk_index: number;
  kind: string;
  section_path: string;
  page_start: number | null;
  page_end: number | null;
  content: string;
  flags: unknown;
  document_title: string;
  version_number: number;
}

function row(id: string, content: string, extra: Partial<Row> = {}): Row {
  return {
    id,
    document_id: 'doc-1',
    version_id: 'ver-1',
    chunk_index: Number(id.replace(/\D/g, '')) * 10,
    kind: 'text',
    section_path: 'Lease',
    page_start: 1,
    page_end: 1,
    content,
    flags: {},
    document_title: 'Lease Agreement',
    version_number: 2,
    ...extra,
  };
}

function fakeTx(data: {
  hasDocuments?: boolean;
  vector?: Array<Row & { cosine: number }>;
  keyword?: Array<Row & { rank: number }>;
}): TenantTx & { queries: Array<{ text: string; values: unknown[] }> } {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const tx = {
    userId: '00000000-0000-4000-8000-000000000001',
    queries,
    query: (text: string, values: unknown[] = []) => {
      queries.push({ text, values });
      if (text.includes('has_documents')) return Promise.resolve({ rows: [{ has_documents: data.hasDocuments ?? true }] });
      if (text.includes('<=>')) return Promise.resolve({ rows: data.vector ?? [] });
      if (text.includes('ts_rank_cd')) return Promise.resolve({ rows: data.keyword ?? [] });
      return Promise.reject(new Error(`unexpected query: ${text}`));
    },
  };
  return tx as unknown as TenantTx & { queries: Array<{ text: string; values: unknown[] }> };
}

const NOTICE = 'The tenant must give 60 days written notice to end the lease.';
const RENT = 'Rent of $1,200 is due on the first day of each month.';
const PETS = 'Pets are allowed with written approval from the landlord.';

describe('retrieve (fake transaction)', () => {
  it('fuses vector and keyword hits, reranks, and reports hybrid mode', async () => {
    const tx = fakeTx({
      vector: [
        { ...row('c1', RENT), cosine: 0.71 },
        { ...row('c2', NOTICE), cosine: 0.69 },
      ],
      keyword: [
        { ...row('c2', NOTICE), rank: 0.4 },
        { ...row('c3', PETS), rank: 0.1 },
      ],
    });
    const result = await retrieve(
      tx,
      { query: 'How much notice must the tenant give to end the lease?', documentIds: null },
      { embedder: new FakeEmbedder(), reranker: new FakeReranker() },
    );
    expect(result.mode).toBe('hybrid');
    expect(result.noDocuments).toBe(false);
    expect(result.candidateCount).toBe(3);
    expect(result.chunks[0]?.chunkId).toBe('c2');
    const top = result.chunks[0];
    expect(top?.scores.vector).toBeCloseTo(0.69);
    expect(top?.scores.keyword).toBeCloseTo(0.4);
    expect(top?.scores.rerank).not.toBeNull();
    expect(top?.scores.rrf).toBeCloseTo(1 / 62 + 1 / 61, 10);
    expect(top).toMatchObject({ documentTitle: 'Lease Agreement', versionNumber: 2, sectionPath: 'Lease', kind: 'text' });
    expect(result.confidence).toBe('high');
    // The query vector and the embedding model id are passed to the vector scan.
    const vectorQuery = tx.queries.find((q) => q.text.includes('<=>'));
    expect(String(vectorQuery?.values[2])).toMatch(/^\[[-0-9.e,]+\]$/);
    expect(vectorQuery?.values[3]).toBe('fake/hash-embedder');
  });

  it('without a reranker keeps fusion order and gates on cosine', async () => {
    const tx = fakeTx({
      vector: [
        { ...row('c1', RENT), cosine: 0.52 },
        { ...row('c2', NOTICE), cosine: 0.5 },
      ],
      keyword: [{ ...row('c2', NOTICE), rank: 0.4 }],
    });
    const result = await retrieve(
      tx,
      { query: 'notice period', documentIds: null },
      { embedder: new FakeEmbedder(), reranker: null },
    );
    expect(result.chunks.map((c) => c.chunkId)).toEqual(['c2', 'c1']);
    expect(result.chunks.every((c) => c.scores.rerank === null)).toBe(true);
    expect(result.confidence).toBe('low');
  });

  it('degrades to keyword_only when there is no embedder (no vector query at all)', async () => {
    const tx = fakeTx({ keyword: [{ ...row('c2', NOTICE), rank: 0.4 }] });
    const result = await retrieve(
      tx,
      { query: 'notice period', documentIds: null },
      { embedder: null, reranker: new FakeReranker() },
    );
    expect(result.mode).toBe('keyword_only');
    expect(tx.queries.some((q) => q.text.includes('<=>'))).toBe(false);
    expect(result.chunks.map((c) => c.chunkId)).toEqual(['c2']);
    expect(result.chunks[0]?.scores.vector).toBeNull();
  });

  it('degrades to keyword_only when the embedder fails', async () => {
    const tx = fakeTx({ keyword: [{ ...row('c2', NOTICE), rank: 0.4 }] });
    const result = await retrieve(
      tx,
      { query: 'notice period', documentIds: null },
      { embedder: new FakeEmbedder({ fail: true }), reranker: null },
    );
    expect(result.mode).toBe('keyword_only');
    expect(result.confidence).toBe('low');
  });

  it('reports vector_only when nothing matches the keywords', async () => {
    const tx = fakeTx({ vector: [{ ...row('c1', RENT), cosine: 0.8 }], keyword: [] });
    const result = await retrieve(
      tx,
      { query: 'monthly payment amount', documentIds: null },
      { embedder: new FakeEmbedder(), reranker: null },
    );
    expect(result.mode).toBe('vector_only');
    expect(result.confidence).toBe('high');
  });

  it('a failing reranker falls back to fusion order and the cosine gate', async () => {
    const tx = fakeTx({ vector: [{ ...row('c1', RENT), cosine: 0.4 }] });
    const result = await retrieve(
      tx,
      { query: 'rent', documentIds: null },
      { embedder: new FakeEmbedder(), reranker: new FakeReranker({ fail: true }) },
    );
    expect(result.chunks[0]?.scores.rerank).toBeNull();
    expect(result.confidence).toBe('none');
  });

  it('gates an unrelated question to none', async () => {
    const tx = fakeTx({ vector: [{ ...row('c1', RENT), cosine: 0.21 }] });
    const result = await retrieve(
      tx,
      { query: 'What is the boiling point of mercury?', documentIds: null },
      { embedder: new FakeEmbedder(), reranker: new FakeReranker() },
    );
    expect(result.confidence).toBe('none');
  });

  it('stops after the scope check when no documents are ready', async () => {
    const tx = fakeTx({ hasDocuments: false });
    const result = await retrieve(
      tx,
      { query: 'notice', documentIds: ['30000000-0000-4000-8000-000000000001', 'not-a-uuid'] },
      { embedder: new FakeEmbedder(), reranker: new FakeReranker() },
    );
    expect(result).toMatchObject({ noDocuments: true, confidence: 'none', chunks: [], candidateCount: 0 });
    expect(tx.queries).toHaveLength(1);
    // Malformed ids are dropped from the scope before reaching SQL.
    expect(tx.queries[0]?.values[1]).toEqual(['30000000-0000-4000-8000-000000000001']);
  });

  it('honours topK and drops near-duplicate neighbours while filling it', async () => {
    const tx = fakeTx({
      vector: [
        { ...row('c1', NOTICE, { chunk_index: 4 }), cosine: 0.9 },
        { ...row('c2', `${NOTICE} Notice must be in writing.`, { chunk_index: 5 }), cosine: 0.89 },
        { ...row('c3', RENT, { chunk_index: 9 }), cosine: 0.5 },
        { ...row('c4', PETS, { chunk_index: 12 }), cosine: 0.4 },
      ],
    });
    const result = await retrieve(
      tx,
      { query: 'notice to end the lease', documentIds: null, topK: 2 },
      { embedder: new FakeEmbedder(), reranker: null },
    );
    expect(result.chunks.map((c) => c.chunkId)).toEqual(['c1', 'c3']);
  });

  it('compares only fusedLimit candidates in detail, but never fewer than topK', async () => {
    const texts = [NOTICE, RENT, PETS, 'Parking is in bay 14.', 'Keys are returned on the last day.', 'The deposit is $2,400.'];
    const vector = texts.map((text, i) => ({ ...row(`c${i + 1}`, text, { chunk_index: i * 3 }), cosine: 0.9 - i * 0.05 }));
    const run = async (params: { topK?: number; fusedLimit?: number }) => {
      const reranker = new FakeReranker();
      const result = await retrieve(
        fakeTx({ vector }),
        { query: 'notice to end the lease', documentIds: null, ...params },
        { embedder: new FakeEmbedder(), reranker },
      );
      return { result, reranked: reranker.calls.at(-1)?.passages.length ?? 0 };
    };

    const shallow = await run({ topK: 2, fusedLimit: 3 });
    expect(shallow.result.candidateCount).toBe(3);
    expect(shallow.reranked).toBe(3);
    expect(shallow.result.chunks).toHaveLength(2);

    const deep = await run({ topK: 2, fusedLimit: 6 });
    expect(deep.result.candidateCount).toBe(6);
    expect(deep.reranked).toBe(6);

    // Asking for 5 passages with a depth of 2 still compares 5 candidates.
    const floor = await run({ topK: 5, fusedLimit: 2 });
    expect(floor.result.candidateCount).toBe(5);
    expect(floor.result.chunks).toHaveLength(5);

    // Left out, both fall back to the tuning defaults (all 6 candidates fit inside them).
    const byDefault = await run({});
    expect(byDefault.result.candidateCount).toBe(6);
    expect(byDefault.result.chunks).toHaveLength(6);
  });

  it('maps flags and table chunks', async () => {
    const tx = fakeTx({
      vector: [
        {
          ...row('c1', '| Plan | Price |\n| --- | --- |\n| Gold | $1,499 |', {
            kind: 'table',
            flags: { suspicious: true, ocr: false, other: 1 },
          }),
          cosine: 0.8,
        },
      ],
    });
    const result = await retrieve(tx, { query: 'gold plan', documentIds: null }, { embedder: new FakeEmbedder(), reranker: null });
    expect(result.chunks[0]?.kind).toBe('table');
    expect(result.chunks[0]?.flags).toEqual({ suspicious: true });
  });

  it('throws when aborted before starting', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      retrieve(fakeTx({}), { query: 'x', documentIds: null, signal: controller.signal }, { embedder: null, reranker: null }),
    ).rejects.toThrow();
  });
});
