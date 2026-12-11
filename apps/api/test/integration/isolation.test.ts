import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  AiSettingsDTO,
  ChatStreamEvent,
  ConversationDTO,
  CreateUploadResponse,
  DocumentDTO,
  MatchDocumentResponse,
  RagSettingsDTO,
} from '@docschat/shared';
import { withTenant } from '../../src/db/pool.js';
import { closeDatabase, countRows, resetDatabase } from './helpers/db.js';
import { fakeAnswerer } from './helpers/fakes.js';
import {
  buildApp,
  drainJobs,
  parseSse,
  sha256Hex,
  signup,
  textFile,
  uploadFile,
  type SignedUp,
} from './helpers/http.js';

const answerer = fakeAnswerer();
const { app, deps } = buildApp({ answerQuestion: answerer.answer });

let alice: SignedUp;
let bob: SignedUp;
const a = { doc: '', version: '', upload: '', conv: '', content: textFile('# Alice Private\n\nAlice salary is 123456.\n') };

beforeAll(async () => {
  await resetDatabase();
  alice = await signup(app, 'Alice');
  bob = await signup(app, 'Bob');

  const up = await uploadFile(alice.agent, 'alice-private.txt', a.content);
  a.doc = up.created.documentId;
  a.version = up.created.uploadId;
  await drainJobs(deps);

  const pending = await alice.agent
    .post('/api/uploads')
    .send({ filename: 'in-progress.txt', sizeBytes: 5, mimeType: 'text/plain', sha256: 'e'.repeat(64) })
    .expect(201);
  a.upload = (pending.body as CreateUploadResponse).uploadId;

  const conv = await alice.agent.post('/api/conversations').send({ title: 'Alice chat' }).expect(201);
  a.conv = (conv.body as ConversationDTO).id;
  const asked = await alice.agent
    .post(`/api/conversations/${a.conv}/messages`)
    .send({ content: 'What is my salary?', clientId: randomUUID() })
    .expect(200);
  expect(parseSse<ChatStreamEvent>(asked.text).at(-1)?.type).toBe('final');

  await alice.agent.put('/api/settings/ai/providers/openai').send({ apiKey: 'sk-good-alice-key-WXYZ' }).expect(200);
  await alice.agent.put('/api/settings/ai/order').send({ order: ['openai'] }).expect(200);
  await alice.agent
    .put('/api/settings/rag')
    .send({ chunkTokens: 200, chunkOverlapTokens: 20, passagesPerAnswer: 9, searchDepth: 36 })
    .expect(200);
});
afterAll(closeDatabase);

describe('cross-tenant isolation', () => {
  it('documents: lists exclude other users; every per-document route answers 404', async () => {
    const list = (await bob.agent.get('/api/documents').expect(200)).body as DocumentDTO[];
    expect(list).toEqual([]);
    const match = (
      await bob.agent
        .post('/api/documents/match')
        .send({ filename: 'alice-private.txt', sha256: sha256Hex(a.content), sizeBytes: a.content.length })
        .expect(200)
    ).body as MatchDocumentResponse;
    expect(match).toEqual({ duplicate: null, versionCandidate: null });

    await bob.agent.get(`/api/documents/${a.doc}`).expect(404);
    await bob.agent.delete(`/api/documents/${a.doc}`).expect(404);
    await bob.agent.delete(`/api/documents/${a.doc}/versions/${a.version}`).expect(404);
    await bob.agent.post(`/api/documents/${a.doc}/versions/${a.version}/retry`).expect(404);
    await bob.agent.post(`/api/documents/${a.doc}/reprocess`).expect(404);
    expect(await countRows('document_versions', 'document_id = $1', [a.doc])).toBe(1);
    await bob.agent.get(`/api/documents/${a.doc}/versions/${a.version}/file`).expect(404);
    await bob.agent.get('/api/documents/not-a-uuid').expect(404);
    expect(await countRows('documents', 'id = $1', [a.doc])).toBe(1);
  });

  it('uploads: cannot add versions to, write parts of, complete or abort another user upload', async () => {
    await bob.agent
      .post('/api/uploads')
      .send({ filename: 'x.txt', sizeBytes: 5, mimeType: 'text/plain', sha256: 'f'.repeat(64), documentId: a.doc })
      .expect(404);
    await bob.agent
      .put(`/api/uploads/${a.upload}/parts/0`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(404);
    await bob.agent.post(`/api/uploads/${a.upload}/complete`).expect(404);
    await bob.agent.delete(`/api/uploads/${a.upload}`).expect(404);
    expect(await countRows('document_versions', 'id = $1', [a.upload])).toBe(1);
    expect(await countRows('file_parts', 'version_id = $1', [a.upload])).toBe(0);
  });

  it('conversations: lists exclude other users; read/update/delete/send answer 404', async () => {
    const list = (await bob.agent.get('/api/conversations').expect(200)).body as ConversationDTO[];
    expect(list).toEqual([]);
    await bob.agent.get(`/api/conversations/${a.conv}`).expect(404);
    await bob.agent.patch(`/api/conversations/${a.conv}`).send({ title: 'pwned' }).expect(404);
    await bob.agent.delete(`/api/conversations/${a.conv}`).expect(404);
    await bob.agent
      .post(`/api/conversations/${a.conv}/messages`)
      .send({ content: 'hi', clientId: randomUUID() })
      .expect(404);
    // Cannot scope a conversation to someone else's document.
    await bob.agent.post('/api/conversations').send({ documentIds: [a.doc] }).expect(400);
    expect(await countRows('conversations', 'id = $1 AND title = $2', [a.conv, 'Alice chat'])).toBe(1);
  });

  it('chat: retrieval for another user never sees the first user chunks', async () => {
    const conv = (await bob.agent.post('/api/conversations').send({}).expect(201)).body as ConversationDTO;
    const res = await bob.agent
      .post(`/api/conversations/${conv.id}/messages`)
      .send({ content: 'What is Alice salary?', clientId: randomUUID() })
      .expect(200);
    const events = parseSse<ChatStreamEvent>(res.text);
    const sources = events.find((e) => e.type === 'sources');
    expect(sources?.type === 'sources' && sources.sources).toEqual([]);
    expect(res.text).not.toContain('123456');
  });

  it('settings: keys and order are per user', async () => {
    const settings = (await bob.agent.get('/api/settings/ai').expect(200)).body as AiSettingsDTO;
    expect(settings.providers.every((p) => !p.hasUserKey)).toBe(true);
    expect(settings.order).not.toEqual(['openai']);
    await bob.agent.delete('/api/settings/ai/providers/openai').expect(204);
    const mine = (await alice.agent.get('/api/settings/ai').expect(200)).body as AiSettingsDTO;
    expect(mine.providers.find((p) => p.provider === 'openai')).toMatchObject({ hasUserKey: true, last4: '…WXYZ' });
    expect(mine.order).toEqual(['openai']);
  });

  it('settings: search settings are per user, and resetting mine leaves theirs alone', async () => {
    const bobs = (await bob.agent.get('/api/settings/rag').expect(200)).body as RagSettingsDTO;
    expect(bobs.customized).toBe(false);
    expect(bobs.values).toEqual(bobs.defaults);
    await bob.agent.delete('/api/settings/rag').expect(204);
    const alices = (await alice.agent.get('/api/settings/rag').expect(200)).body as RagSettingsDTO;
    expect(alices.customized).toBe(true);
    expect(alices.values).toEqual({ chunkTokens: 200, chunkOverlapTokens: 20, passagesPerAnswer: 9, searchDepth: 36 });
    // Each user's answers are given that user's own values.
    const aliceInput = answerer.inputs.findLast((i) => i.userId === alice.user.id);
    const bobInput = answerer.inputs.findLast((i) => i.userId === bob.user.id);
    expect(bobInput?.search).toEqual({
      passagesPerAnswer: bobs.defaults.passagesPerAnswer,
      searchDepth: bobs.defaults.searchDepth,
    });
    // Alice asked before she changed her settings (see beforeAll), so that answer used the defaults.
    expect(aliceInput?.search).toEqual(bobInput?.search);
  });

  it('row-level security returns zero rows of another user from every tenant table', async () => {
    const tables = [
      'documents',
      'document_versions',
      'file_parts',
      'chunks',
      'conversations',
      'messages',
      'message_citations',
      'jobs',
      'user_api_keys',
      'user_ai_settings',
      'user_rag_settings',
    ];
    for (const table of tables) {
      const seen = await withTenant(bob.user.id, async (tx) => {
        const { rows } = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [
          alice.user.id,
        ]);
        return rows[0]?.n;
      });
      expect(seen, table).toBe(0);
      expect(await countRows(table, 'user_id = $1', [alice.user.id]), `${table} exists for alice`).toBeGreaterThan(0);
    }
    // Writes into another tenant are refused by the policy's WITH CHECK.
    await expect(
      withTenant(bob.user.id, (tx) =>
        tx.query('INSERT INTO conversations (user_id, title) VALUES ($1, $2)', [alice.user.id, 'smuggled']),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withTenant(bob.user.id, (tx) =>
        tx.query(
          `INSERT INTO user_rag_settings (user_id, chunk_tokens, chunk_overlap_tokens, passages_per_answer, search_depth)
           VALUES ($1, 300, 30, 6, 24)
           ON CONFLICT (user_id) DO UPDATE SET chunk_tokens = 300`,
          [alice.user.id],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(await countRows('user_rag_settings', 'user_id = $1 AND chunk_tokens = 200', [alice.user.id])).toBe(1);
  });
});
