import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../../src/db/migrate.js';
import { closePool, pool, systemDb, withTenant } from '../../../src/db/pool.js';
import { toPgVector } from '../../../src/ml/types.js';
import { NO_DOCUMENTS_MESSAGE, answerQuestion } from '../../../src/rag/answer.js';
import { retrieveWithTenant } from '../../../src/rag/retrieve.js';
import type { AnswerResult } from '../../../src/rag/types.js';
import { FakeChain, FakeEmbedder, FakeReranker, answerSteps, collect } from '../../unit/rag/fakes.js';

/*
 * Retrieval against real Postgres + pgvector with row-level security. Uses the dedicated
 * docschat_test_rag database (vitest project "integration-rag"); skipped when it is unreachable.
 */

async function databaseReachable(): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

const dbUp = await databaseReachable();
const embedder = new FakeEmbedder();
const reranker = new FakeReranker();
const userIds: string[] = [];

function first<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('expected a row');
  return row;
}

async function createUser(): Promise<string> {
  const { rows } = await systemDb.query<{ id: string }>(
    `INSERT INTO users (email, name, password_hash) VALUES ($1, 'RAG test', 'not-a-real-hash') RETURNING id`,
    [`rag-${randomUUID()}@example.test`],
  );
  const id = first(rows).id;
  userIds.push(id);
  return id;
}

interface ChunkSpec {
  content: string;
  kind?: 'text' | 'table';
  sectionPath?: string;
  page?: number;
}

/** A document with one or more versions; `current` = index of the current version (null = none ready). */
async function createDocument(
  userId: string,
  title: string,
  versions: ChunkSpec[][],
  options: { current?: number | null; embeddingModel?: string } = {},
): Promise<{ documentId: string; versionIds: string[] }> {
  return withTenant(userId, async (tx) => {
    const doc = await tx.query<{ id: string }>(
      'INSERT INTO documents (user_id, title, name_key) VALUES ($1, $2, $3) RETURNING id',
      [userId, title, title.toLowerCase()],
    );
    const documentId = first(doc.rows).id;
    const versionIds: string[] = [];
    for (const [v, chunks] of versions.entries()) {
      const version = await tx.query<{ id: string }>(
        `INSERT INTO document_versions (user_id, document_id, version_number, filename, mime_type, file_kind,
                                        size_bytes, sha256, status, embedding_model)
         VALUES ($1, $2, $3, $4, 'text/plain', 'txt', 100, $5, 'ready', $6) RETURNING id`,
        [userId, documentId, v + 1, `${title}.txt`, randomUUID().replace(/-/g, ''), options.embeddingModel ?? embedder.id],
      );
      const versionId = first(version.rows).id;
      versionIds.push(versionId);
      for (const [index, spec] of chunks.entries()) {
        const embedText = `Document: ${title}\nSection: ${spec.sectionPath ?? ''}\n\n${spec.content}`;
        await tx.query(
          `INSERT INTO chunks (user_id, document_id, version_id, chunk_index, kind, section_path, page_start, page_end,
                               content, token_count, embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10::vector)`,
          [
            userId,
            documentId,
            versionId,
            index,
            spec.kind ?? 'text',
            spec.sectionPath ?? '',
            spec.page ?? null,
            spec.content,
            Math.ceil(spec.content.length / 4),
            toPgVector(embedder.embed(embedText)),
          ],
        );
      }
    }
    const current = options.current === undefined ? versions.length - 1 : options.current;
    if (current !== null) {
      await tx.query('UPDATE documents SET current_version_id = $2 WHERE id = $1', [documentId, versionIds[current]]);
    }
    return { documentId, versionIds };
  });
}

const HANDBOOK_V1: ChunkSpec[] = [
  { content: 'Employees must give 30 days notice before resigning.', sectionPath: 'Leaving the company', page: 3 },
  { content: 'Holiday allowance is 25 days per calendar year.', sectionPath: 'Holidays', page: 5 },
];
const HANDBOOK_V2: ChunkSpec[] = [
  { content: 'Employees must give 45 days notice before resigning.', sectionPath: 'Leaving the company', page: 3 },
  { content: 'Holiday allowance is 27 days per calendar year.', sectionPath: 'Holidays', page: 6 },
];
const TRAVEL: ChunkSpec[] = [
  { content: 'Employees may claim 40 dollars per day for meals while travelling on business.', sectionPath: 'Meals' },
];
const NOTICE_QUESTION = 'How many days notice must employees give before resigning?';

describe.skipIf(!dbUp)('retrieval (Postgres)', () => {
  beforeAll(async () => {
    await migrate();
  });

  afterAll(async () => {
    if (userIds.length) await systemDb.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    await closePool();
  });

  it('only ever reads the current version, before and after a version flip', async () => {
    const userId = await createUser();
    const { documentId, versionIds } = await createDocument(userId, 'Employee Handbook', [HANDBOOK_V1, HANDBOOK_V2], {
      current: 0,
    });
    const [v1, v2] = versionIds;

    const before = await retrieveWithTenant(userId, { query: NOTICE_QUESTION, documentIds: null }, { embedder, reranker });
    expect(before.mode).toBe('hybrid');
    expect(before.chunks.length).toBeGreaterThan(0);
    expect(before.chunks.every((c) => c.versionId === v1)).toBe(true);
    expect(before.chunks[0]).toMatchObject({
      content: 'Employees must give 30 days notice before resigning.',
      documentId,
      documentTitle: 'Employee Handbook',
      versionNumber: 1,
      sectionPath: 'Leaving the company',
      pageStart: 3,
      kind: 'text',
    });

    // Flip the pointer. (The pipeline also deletes v1's chunks; leaving them proves the join alone protects us.)
    await withTenant(userId, (tx) => tx.query('UPDATE documents SET current_version_id = $2 WHERE id = $1', [documentId, v2]));
    for (const deps of [
      { embedder, reranker },
      { embedder: null, reranker: null },
    ]) {
      const after = await retrieveWithTenant(userId, { query: NOTICE_QUESTION, documentIds: null }, deps);
      expect(after.chunks.length).toBeGreaterThan(0);
      expect(after.chunks.every((c) => c.versionId === v2)).toBe(true);
      expect(after.chunks.map((c) => c.content)).toContain('Employees must give 45 days notice before resigning.');
      expect(after.chunks.some((c) => c.content.includes('30 days'))).toBe(false);
    }
  });

  it('ignores documents that have no ready version', async () => {
    const userId = await createUser();
    await createDocument(userId, 'Draft Handbook', [HANDBOOK_V1], { current: null });
    const result = await retrieveWithTenant(userId, { query: NOTICE_QUESTION, documentIds: null }, { embedder, reranker });
    expect(result).toMatchObject({ noDocuments: true, chunks: [], confidence: 'none' });
  });

  it('filters by document scope', async () => {
    const userId = await createUser();
    const handbook = await createDocument(userId, 'Employee Handbook', [HANDBOOK_V2]);
    const travel = await createDocument(userId, 'Travel Policy', [TRAVEL]);
    const query = 'How many days and dollars can employees claim?';

    const all = await retrieveWithTenant(userId, { query, documentIds: null }, { embedder, reranker });
    expect(new Set(all.chunks.map((c) => c.documentId))).toEqual(new Set([handbook.documentId, travel.documentId]));

    const scoped = await retrieveWithTenant(userId, { query, documentIds: [travel.documentId] }, { embedder, reranker });
    expect(scoped.chunks.length).toBeGreaterThan(0);
    expect(scoped.chunks.every((c) => c.documentId === travel.documentId)).toBe(true);

    const missing = await retrieveWithTenant(userId, { query, documentIds: [randomUUID()] }, { embedder, reranker });
    expect(missing.noDocuments).toBe(true);
  });

  it("never returns another user's chunks", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const aliceDoc = await createDocument(alice, 'Employee Handbook', [HANDBOOK_V2]);
    const bobDoc = await createDocument(bob, 'Zebra Handbook', [
      [{ content: 'Employees must give 45 days notice before resigning. Zebra crossings are painted white.' }],
    ]);
    const query = 'zebra crossings painted white notice resigning';

    const asAlice = await retrieveWithTenant(alice, { query, documentIds: null }, { embedder, reranker });
    expect(asAlice.chunks.length).toBeGreaterThan(0);
    expect(asAlice.chunks.every((c) => c.documentId === aliceDoc.documentId)).toBe(true);
    expect(asAlice.chunks.some((c) => c.content.includes('Zebra'))).toBe(false);

    // Naming Bob's document explicitly doesn't help: row-level security hides it.
    const targeted = await retrieveWithTenant(alice, { query, documentIds: [bobDoc.documentId] }, { embedder, reranker });
    expect(targeted).toMatchObject({ noDocuments: true, chunks: [] });

    // Sanity: Bob does find his own chunk; and RLS alone limits even an unfiltered count.
    const asBob = await retrieveWithTenant(bob, { query, documentIds: null }, { embedder, reranker });
    expect(asBob.chunks[0]?.documentId).toBe(bobDoc.documentId);
    const visible = await withTenant(alice, (tx) => tx.query<{ n: number }>('SELECT count(*)::int AS n FROM chunks'));
    expect(first(visible.rows).n).toBe(HANDBOOK_V2.length);
  });

  it('works keyword-only when there is no embedder', async () => {
    const userId = await createUser();
    await createDocument(userId, 'Employee Handbook', [HANDBOOK_V2]);
    const result = await retrieveWithTenant(
      userId,
      { query: 'notice before resigning', documentIds: null },
      { embedder: null, reranker: null },
    );
    expect(result.mode).toBe('keyword_only');
    expect(result.chunks[0]?.content).toBe('Employees must give 45 days notice before resigning.');
    expect(result.chunks[0]?.scores.vector).toBeNull();
    expect(result.chunks[0]?.scores.keyword).toBeGreaterThan(0);
    expect(result.confidence).toBe('low');
  });

  it('gates an unrelated question to none', async () => {
    const userId = await createUser();
    await createDocument(userId, 'Employee Handbook', [HANDBOOK_V2]);
    await createDocument(userId, 'Travel Policy', [TRAVEL]);
    const result = await retrieveWithTenant(
      userId,
      { query: 'What is the boiling point of mercury on Venus?', documentIds: null },
      { embedder, reranker },
    );
    expect(result.noDocuments).toBe(false);
    expect(result.candidateCount).toBeGreaterThan(0);
    expect(result.confidence).toBe('none');
  });

  it('finds a table chunk by a cell value', async () => {
    const userId = await createUser();
    const table = [
      '| SKU | Product | Price |',
      '| --- | --- | --- |',
      '| ZX-4471 | Widget Pro | $1,499 |',
      '| QB-2210 | Gadget Max | $899 |',
    ].join('\n');
    await createDocument(userId, 'Price List', [
      [
        { content: 'All prices include VAT and free delivery within the EU.', sectionPath: 'Terms' },
        { content: table, kind: 'table', sectionPath: 'Prices' },
      ],
    ]);
    await createDocument(userId, 'Employee Handbook', [HANDBOOK_V2]);
    for (const deps of [
      { embedder, reranker },
      { embedder: null, reranker: null },
    ]) {
      const result = await retrieveWithTenant(userId, { query: 'What does QB-2210 cost?', documentIds: null }, deps);
      expect(result.chunks[0]?.kind).toBe('table');
      expect(result.chunks[0]?.content).toContain('| QB-2210 | Gadget Max | $899 |');
      expect(result.confidence).not.toBe('none');
    }
  });

  it('never compares vectors from a different embedding model (keyword search still works)', async () => {
    const userId = await createUser();
    await createDocument(userId, 'Employee Handbook', [HANDBOOK_V2], { embeddingModel: 'some/other-model' });
    const result = await retrieveWithTenant(userId, { query: NOTICE_QUESTION, documentIds: null }, { embedder, reranker });
    expect(result.mode).toBe('keyword_only');
    expect(result.chunks.every((c) => c.scores.vector === null)).toBe(true);
    expect(result.chunks[0]?.content).toContain('45 days');
  });

  describe('answerQuestion over real retrieval', () => {
    async function ask(userId: string, chain: FakeChain): Promise<AnswerResult> {
      const events = await collect(
        answerQuestion(
          {
            userId,
            llm: { privacyMode: 'standard' },
            question: NOTICE_QUESTION,
            history: [],
            documentIds: null,
            signal: new AbortController().signal,
          },
          { chain, embedder, reranker },
        ),
      );
      const last = events.at(-1);
      if (last?.type !== 'result') throw new Error('no result');
      return last.result;
    }

    it('answers from the current version with verified citations', async () => {
      const userId = await createUser();
      const { versionIds } = await createDocument(userId, 'Employee Handbook', [HANDBOOK_V1, HANDBOOK_V2]);
      const chain = new FakeChain({ stream: answerSteps('Employees must give 45 days notice before resigning [1].') });
      const result = await ask(userId, chain);
      expect(result.answerStatus).toBe('verified');
      expect(result.citations).toHaveLength(1);
      expect(result.citations[0]).toMatchObject({ marker: 1, versionId: versionIds[1], versionNumber: 2 });
      const prompt = chain.streamCalls[0]?.req.messages[0]?.content ?? '';
      expect(prompt).toContain('Employees must give 45 days notice before resigning.');
      expect(prompt).not.toContain('30 days');
    });

    it('says there are no documents without calling a model', async () => {
      const userId = await createUser();
      const chain = new FakeChain({ stream: answerSteps('unused') });
      const result = await ask(userId, chain);
      expect(result).toMatchObject({ answerStatus: 'not_found', content: NO_DOCUMENTS_MESSAGE, citations: [] });
      expect(chain.streamCalls).toHaveLength(0);
    });
  });
});
