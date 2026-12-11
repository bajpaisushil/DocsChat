import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ApiErrorBody,
  ChatStreamEvent,
  ConversationDTO,
  DocumentDTO,
  DocumentDetailDTO,
  RagSettingsDTO,
  RagSettingsValues,
} from '@docschat/shared';
import { chunkDocument } from '../../src/ingest/chunker.js';
import type { ChunkOptions } from '../../src/ingest/types.js';
import { MAX_OVERLAP_SHARE, RAG_DEFAULTS, RAG_LIMITS, loadRagValues } from '../../src/settings/rag-settings.js';
import { closeDatabase, countRows, resetDatabase, systemDb } from './helpers/db.js';
import { fakeAnswerer, fakeIngest } from './helpers/fakes.js';
import { browser, buildApp, drainJobs, parseSse, signup, textFile, uploadFile, type SignedUp } from './helpers/http.js';

/**
 * The search settings end to end: the settings API, a real chunker run with the saved sizes, the
 * sizes recorded on the version, "split again", and the values handed to the answerer.
 */

const chunkCalls: ChunkOptions[] = [];
const answerer = fakeAnswerer();
const { app, deps } = buildApp({
  answerQuestion: answerer.answer,
  // The real chunker, so a saved passage size really changes how a document is split.
  ingest: fakeIngest({
    chunkDocument: (doc, opts) => {
      chunkCalls.push(opts);
      return chunkDocument(doc, opts);
    },
  }),
});

let alice: SignedUp;
let bob: SignedUp;

const CUSTOM: RagSettingsValues = { chunkTokens: 150, chunkOverlapTokens: 0, passagesPerAnswer: 9, searchDepth: 36 };

/** 30 paragraphs of about 90 tokens each: several passages at any allowed passage size. */
function handbook(edition: string): Buffer {
  const sentence = 'Staff must record every delivery in the ledger before the end of the working day. ';
  const paras = Array.from({ length: 30 }, (_, i) => `Rule ${i + 1} of the ${edition} handbook. ${sentence.repeat(4)}`.trim());
  return textFile(`# Warehouse Handbook\n\n${paras.join('\n\n')}\n`);
}

async function getSettings(who: SignedUp): Promise<RagSettingsDTO> {
  return (await who.agent.get('/api/settings/rag').expect(200)).body as RagSettingsDTO;
}

async function detail(who: SignedUp, documentId: string): Promise<DocumentDetailDTO> {
  return (await who.agent.get(`/api/documents/${documentId}`).expect(200)).body as DocumentDetailDTO;
}

beforeAll(async () => {
  await resetDatabase();
  alice = await signup(app, 'Alice');
  bob = await signup(app, 'Bob');
});
afterAll(closeDatabase);

describe('search settings API', () => {
  it('shows the defaults, the limits and the overlap rule before anything is saved', async () => {
    const body = await getSettings(alice);
    expect(body).toEqual({
      values: RAG_DEFAULTS,
      defaults: RAG_DEFAULTS,
      limits: RAG_LIMITS,
      maxOverlapShare: MAX_OVERLAP_SHARE,
      customized: false,
    });
    expect(await countRows('user_rag_settings')).toBe(0);
  });

  it('needs a session', async () => {
    const anonymous = browser(app);
    await anonymous.get('/api/settings/rag').expect(401);
    await anonymous.put('/api/settings/rag').send(CUSTOM).expect(401);
    await anonymous.delete('/api/settings/rag').expect(401);
  });

  it('saves valid values for this user only', async () => {
    const saved = (await alice.agent.put('/api/settings/rag').send(CUSTOM).expect(200)).body as RagSettingsDTO;
    expect(saved.values).toEqual(CUSTOM);
    expect(saved.customized).toBe(true);
    expect(saved.defaults).toEqual(RAG_DEFAULTS);

    expect((await getSettings(alice)).values).toEqual(CUSTOM);
    expect(await loadRagValues(alice.user.id)).toEqual(CUSTOM);
    expect((await getSettings(bob)).customized).toBe(false);
    expect(await loadRagValues(bob.user.id)).toEqual(RAG_DEFAULTS);
    expect(await countRows('user_rag_settings')).toBe(1);
    expect(await countRows('user_rag_settings', 'user_id = $1', [alice.user.id])).toBe(1);
  });

  it('rejects values outside the limits with the field named, and changes nothing', async () => {
    const tooBig = await alice.agent
      .put('/api/settings/rag')
      .send({ ...CUSTOM, chunkTokens: RAG_LIMITS.chunkTokens.max + 100 })
      .expect(400);
    const error = (tooBig.body as ApiErrorBody).error;
    expect(error.code).toBe('validation_failed');
    expect(error.message).toContain(`Passage size can be at most ${RAG_LIMITS.chunkTokens.max}`);

    const overlap = await alice.agent
      .put('/api/settings/rag')
      .send({ ...CUSTOM, chunkTokens: 200, chunkOverlapTokens: 150 })
      .expect(400);
    expect((overlap.body as ApiErrorBody).error.message).toContain('Overlap can be at most half of the passage size (100');

    await alice.agent.put('/api/settings/rag').send({ chunkTokens: 300 }).expect(400);
    await alice.agent.put('/api/settings/rag').send({ ...CUSTOM, searchDepth: '36' }).expect(400);
    await alice.agent.put('/api/settings/rag').send({ ...CUSTOM, passagesPerAnswer: 6.5 }).expect(400);
    expect((await getSettings(alice)).values).toEqual(CUSTOM);
  });

  it('brings a stored value back inside the limits if the limits were tightened later', async () => {
    await systemDb.query('UPDATE user_rag_settings SET chunk_tokens = 1900, chunk_overlap_tokens = 990 WHERE user_id = $1', [
      alice.user.id,
    ]);
    const body = await getSettings(alice);
    expect(body.values.chunkTokens).toBe(RAG_LIMITS.chunkTokens.max);
    expect(body.values.chunkOverlapTokens).toBe(RAG_LIMITS.chunkOverlapTokens.max);
    await alice.agent.put('/api/settings/rag').send(CUSTOM).expect(200);
  });

  it('goes back to the defaults on DELETE, and when the defaults themselves are saved', async () => {
    await bob.agent.put('/api/settings/rag').send({ ...RAG_DEFAULTS, passagesPerAnswer: 4 }).expect(200);
    expect(await countRows('user_rag_settings', 'user_id = $1', [bob.user.id])).toBe(1);
    const back = (await bob.agent.put('/api/settings/rag').send({ ...RAG_DEFAULTS }).expect(200)).body as RagSettingsDTO;
    expect(back.customized).toBe(false);
    expect(await countRows('user_rag_settings', 'user_id = $1', [bob.user.id])).toBe(0);

    await bob.agent.put('/api/settings/rag').send({ ...RAG_DEFAULTS, searchDepth: 40 }).expect(200);
    await bob.agent.delete('/api/settings/rag').expect(204);
    expect(await getSettings(bob)).toMatchObject({ values: RAG_DEFAULTS, customized: false });
    // Deleting when nothing is saved is fine too.
    await bob.agent.delete('/api/settings/rag').expect(204);
    // Alice's settings were never touched.
    expect((await getSettings(alice)).values).toEqual(CUSTOM);
  });
});

describe('passage size and overlap are used when a document is processed', () => {
  let aliceDoc: string;
  let aliceV1: string;
  let aliceChunks: number;

  it("splits an upload with its owner's sizes and records them on the version", async () => {
    const mine = await uploadFile(alice.agent, 'warehouse-handbook.txt', handbook('first'));
    const theirs = await uploadFile(bob.agent, 'warehouse-handbook.txt', handbook('first'));
    aliceDoc = mine.created.documentId;
    aliceV1 = mine.created.uploadId;
    expect(await drainJobs(deps)).toBe(2);

    // What the chunker was given: Alice's sizes (hard maximum scaled with them), then the defaults.
    expect(chunkCalls).toHaveLength(2);
    expect(chunkCalls).toContainEqual({ docTitle: 'Warehouse Handbook', targetTokens: 150, maxTokens: 237, overlapTokens: 0 });
    expect(chunkCalls).toContainEqual({ docTitle: 'Warehouse Handbook', targetTokens: 380, maxTokens: 600, overlapTokens: 50 });

    const a = await detail(alice, aliceDoc);
    const b = await detail(bob, theirs.created.documentId);
    expect(a.current?.chunking).toEqual({ chunkTokens: 150, chunkOverlapTokens: 0 });
    expect(b.current?.chunking).toEqual({ chunkTokens: 380, chunkOverlapTokens: 50 });
    aliceChunks = a.current?.chunkCount ?? 0;
    expect(aliceChunks).toBeGreaterThan(b.current?.chunkCount ?? Infinity);
    expect(await countRows('chunks', 'version_id = $1', [aliceV1])).toBe(aliceChunks);
    // The list endpoint reports it as well.
    const list = (await alice.agent.get('/api/documents').expect(200)).body as DocumentDTO[];
    expect(list[0]?.current?.chunking).toEqual({ chunkTokens: 150, chunkOverlapTokens: 0 });
  });

  it('a version that has not been split yet has no sizes', async () => {
    const waiting = await uploadFile(bob.agent, 'second.txt', handbook('waiting'));
    const doc = await detail(bob, waiting.created.documentId);
    expect(doc.pending?.chunking).toBeNull();
    // Nothing is ready, so there is nothing to split again.
    const res = await bob.agent.post(`/api/documents/${waiting.created.documentId}/reprocess`).expect(409);
    expect((res.body as ApiErrorBody).error.message).toContain('still being processed');
    await drainJobs(deps);
  });

  it('changing the sizes does not touch documents that were already processed', async () => {
    await alice.agent.put('/api/settings/rag').send({ ...CUSTOM, chunkTokens: 500 }).expect(200);
    const doc = await detail(alice, aliceDoc);
    expect(doc.current?.id).toBe(aliceV1);
    expect(doc.current?.chunking).toEqual({ chunkTokens: 150, chunkOverlapTokens: 0 });
    expect(await countRows('chunks', 'version_id = $1', [aliceV1])).toBe(aliceChunks);
  });

  it('refuses the identical file as a new upload, which is why "split again" exists', async () => {
    const again = await uploadFile(alice.agent, 'warehouse-handbook.txt', handbook('first'), { documentId: aliceDoc });
    expect(again.completeStatus).toBe(409);
    expect((again.completeBody as ApiErrorBody).error.code).toBe('duplicate_document');
  });

  it('splits a document again as a new version; answers keep the old passages until it is ready', async () => {
    const res = await alice.agent.post(`/api/documents/${aliceDoc}/reprocess`).expect(200);
    const queued = res.body as DocumentDTO;
    expect(queued.current?.id).toBe(aliceV1);
    expect(queued.pending).toMatchObject({ status: 'queued', versionNumber: 2, filename: 'warehouse-handbook.txt', chunking: null });
    expect(queued.versionCount).toBe(2);
    const v2 = queued.pending?.id ?? '';

    // Until the new version is ready nothing changes for answers.
    expect(await countRows('chunks', 'version_id = $1', [aliceV1])).toBe(aliceChunks);
    expect(await countRows('chunks', 'version_id = $1', [v2])).toBe(0);
    expect(await countRows('jobs', "version_id = $1 AND status = 'queued'", [v2])).toBe(1);
    // One at a time.
    const twice = await alice.agent.post(`/api/documents/${aliceDoc}/reprocess`).expect(409);
    expect((twice.body as ApiErrorBody).error.code).toBe('conflict');
    expect(await countRows('document_versions', 'document_id = $1', [aliceDoc])).toBe(2);

    expect(await drainJobs(deps)).toBe(1);
    const after = await detail(alice, aliceDoc);
    expect(after.current).toMatchObject({ id: v2, status: 'ready', versionNumber: 2 });
    expect(after.current?.chunking).toEqual({ chunkTokens: 500, chunkOverlapTokens: 0 });
    expect(after.pending).toBeNull();
    expect(after.title).toBe('Warehouse Handbook');
    // Bigger passages: fewer of them. The old version is history and its passages are gone.
    expect(after.current?.chunkCount ?? Infinity).toBeLessThan(aliceChunks);
    expect(await countRows('chunks', 'version_id = $1', [aliceV1])).toBe(0);
    expect(await countRows('chunks', 'version_id = $1 AND embedding IS NULL', [v2])).toBe(0);
    expect(after.versions.find((v) => v.id === aliceV1)).toMatchObject({ status: 'superseded' });
    expect(after.versions.find((v) => v.id === aliceV1)?.chunking).toEqual({ chunkTokens: 150, chunkOverlapTokens: 0 });

    // The new version carries its own copy of the original file, byte for byte.
    const file = await alice.agent
      .get(`/api/documents/${aliceDoc}/versions/${v2}/file`)
      .buffer(true)
      .parse((r, cb) => {
        const parts: Buffer[] = [];
        r.on('data', (c: Buffer) => parts.push(c));
        r.on('end', () => cb(null, Buffer.concat(parts)));
      })
      .expect(200);
    const bytes: unknown = file.body;
    expect(Buffer.isBuffer(bytes) && bytes.equals(handbook('first'))).toBe(true);
    // Deleting the old version afterwards does not take the new one's file with it.
    await alice.agent.delete(`/api/documents/${aliceDoc}/versions/${aliceV1}`).expect(204);
    expect(await countRows('file_parts', 'version_id = $1', [v2])).toBeGreaterThan(0);
  });

  it('answers 404 for a document that does not exist or belongs to someone else', async () => {
    await alice.agent.post(`/api/documents/${randomUUID()}/reprocess`).expect(404);
    await alice.agent.post('/api/documents/not-a-uuid/reprocess').expect(404);
    await bob.agent.post(`/api/documents/${aliceDoc}/reprocess`).expect(404);
    expect(await countRows('document_versions', 'document_id = $1', [aliceDoc])).toBe(1);
  });
});

describe('passages per answer and search depth are used on the next question', () => {
  it("hands each user's own values to the answerer", async () => {
    const ask = async (who: SignedUp) => {
      const conv = (await who.agent.post('/api/conversations').send({}).expect(201)).body as ConversationDTO;
      const res = await who.agent
        .post(`/api/conversations/${conv.id}/messages`)
        .send({ content: 'When must deliveries be recorded?', clientId: randomUUID() })
        .expect(200);
      expect(parseSse<ChatStreamEvent>(res.text).at(-1)?.type).toBe('final');
      return answerer.inputs.at(-1);
    };

    expect((await ask(alice))?.search).toEqual({ passagesPerAnswer: 9, searchDepth: 36 });
    expect((await ask(bob))?.search).toEqual({
      passagesPerAnswer: RAG_DEFAULTS.passagesPerAnswer,
      searchDepth: RAG_DEFAULTS.searchDepth,
    });

    // A change applies from the very next question, with no reprocessing.
    await alice.agent.put('/api/settings/rag').send({ ...CUSTOM, passagesPerAnswer: 3, searchDepth: 12 }).expect(200);
    expect((await ask(alice))?.search).toEqual({ passagesPerAnswer: 3, searchDepth: 12 });
    await alice.agent.delete('/api/settings/rag').expect(204);
    expect((await ask(alice))?.search).toEqual({
      passagesPerAnswer: RAG_DEFAULTS.passagesPerAnswer,
      searchDepth: RAG_DEFAULTS.searchDepth,
    });
  });
});
