import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatStreamEvent, ConversationDTO, ConversationDetailDTO } from '@docschat/shared';
import { closeDatabase, countRows, resetDatabase, systemDb } from './helpers/db.js';
import { fakeAnswerer } from './helpers/fakes.js';
import { buildApp, drainJobs, parseSse, signup, textFile, uploadFile, type Agent } from './helpers/http.js';

const answerer = fakeAnswerer();
const { app, deps } = buildApp({ answerQuestion: answerer.answer });

beforeAll(resetDatabase);
afterAll(closeDatabase);

async function ingest(agent: Agent, name: string, body: string, documentId?: string) {
  const up = await uploadFile(agent, name, textFile(body), documentId ? { documentId } : {});
  await drainJobs(deps);
  return up.created;
}

async function askScoped(agent: Agent, documentIds: string[] | null) {
  const conv = (await agent.post('/api/conversations').send({ documentIds }).expect(201)).body as ConversationDTO;
  const res = await agent
    .post(`/api/conversations/${conv.id}/messages`)
    .send({ content: 'What does it say?', clientId: randomUUID() })
    .expect(200);
  const final = parseSse<ChatStreamEvent>(res.text).at(-1);
  if (final?.type !== 'final') throw new Error('expected final');
  return { conv, answer: final.message };
}

describe('deletion', () => {
  it('deleting a document purges versions, chunks, bytes and jobs, and redacts answers that cited it', async () => {
    const { agent } = await signup(app);
    const doc = await ingest(agent, 'secret-plan.txt', '# Secret Plan\n\nLaunch on 1 March 2027.\n');
    const keep = await ingest(agent, 'other.txt', '# Other\n\nUnrelated content stays.\n');
    const cited = await askScoped(agent, [doc.documentId]);
    const unrelated = await askScoped(agent, [keep.documentId]);
    expect(cited.answer.citations[0]?.documentId).toBe(doc.documentId);

    await agent.delete(`/api/documents/${doc.documentId}`).expect(204);

    expect(await countRows('documents', 'id = $1', [doc.documentId])).toBe(0);
    expect(await countRows('document_versions', 'document_id = $1', [doc.documentId])).toBe(0);
    expect(await countRows('chunks', 'document_id = $1', [doc.documentId])).toBe(0);
    expect(await countRows('file_parts', 'version_id = $1', [doc.uploadId])).toBe(0);
    expect(await countRows('jobs', 'version_id = $1', [doc.uploadId])).toBe(0);
    expect(await countRows('message_citations', 'message_id = $1', [cited.answer.id])).toBe(0);

    const { rows } = await systemDb.query<{ content: string; status: string; verification: unknown }>(
      'SELECT content, status, verification FROM messages WHERE id = $1',
      [cited.answer.id],
    );
    expect(rows[0]).toEqual({ content: '', status: 'redacted', verification: null });

    const detail = (await agent.get(`/api/conversations/${cited.conv.id}`).expect(200)).body as ConversationDetailDTO;
    expect(detail.conversation.documentIds).toEqual([]);
    expect(detail.messages[1]).toMatchObject({ status: 'redacted', content: '', citations: [], verification: null });

    // An answer that did not cite the document is untouched.
    const other = (await agent.get(`/api/conversations/${unrelated.conv.id}`).expect(200)).body as ConversationDetailDTO;
    expect(other.messages[1]).toMatchObject({ status: 'complete' });
    expect(other.messages[1]?.citations).toHaveLength(1);

    await agent.get(`/api/documents/${doc.documentId}`).expect(404);
    await agent.delete(`/api/documents/${doc.documentId}`).expect(404);
  });

  it('deletes a superseded version (redacting answers that cited it) but refuses the current one', async () => {
    const { agent } = await signup(app);
    const v1 = await ingest(agent, 'rates.txt', '# Rates\n\nThe fee is 100 EUR.\n');
    const asked = await askScoped(agent, [v1.documentId]);
    const v2 = await ingest(agent, 'rates-v2.txt', '# Rates\n\nThe fee is 120 EUR.\n', v1.documentId);

    const current = await agent.delete(`/api/documents/${v1.documentId}/versions/${v2.uploadId}`).expect(409);
    expect((current.body as { error: { code: string } }).error.code).toBe('conflict');

    await agent.delete(`/api/documents/${v1.documentId}/versions/${v1.uploadId}`).expect(204);
    expect(await countRows('document_versions', 'id = $1', [v1.uploadId])).toBe(0);
    expect(await countRows('file_parts', 'version_id = $1', [v1.uploadId])).toBe(0);
    expect(await countRows('document_versions', 'id = $1', [v2.uploadId])).toBe(1);
    const { rows } = await systemDb.query<{ status: string }>('SELECT status FROM messages WHERE id = $1', [
      asked.answer.id,
    ]);
    expect(rows[0]?.status).toBe('redacted');
    await agent.delete(`/api/documents/${v1.documentId}/versions/${randomUUID()}`).expect(404);
  });

  it('streams the original file with inline disposition and no-store caching', async () => {
    const { agent } = await signup(app);
    const body = '# Häuser\n\nBytes must round-trip exactly: ünïcödé ✓\n';
    const up = await ingest(agent, 'Häuser & Co.md', body);
    const res = await agent
      .get(`/api/documents/${up.documentId}/versions/${up.uploadId}/file`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(res.headers['content-type']).toBe('text/markdown; charset=utf-8');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['content-disposition']).toMatch(/^inline; filename="H_user & Co.md"; filename\*=UTF-8''H%C3%A4user%20%26%20Co.md$/);
    const bytes: unknown = res.body;
    expect(Buffer.isBuffer(bytes) && bytes.toString('utf8')).toBe(body);
  });

  it('deleting the account removes every row that belonged to the user', async () => {
    const { agent, user } = await signup(app);
    await ingest(agent, 'mine.txt', '# Mine\n\nPersonal notes.\n');
    await askScoped(agent, null);
    await agent.put('/api/settings/ai/order').send({ order: ['ollama'] }).expect(200);
    await agent
      .put('/api/settings/rag')
      .send({ chunkTokens: 300, chunkOverlapTokens: 30, passagesPerAnswer: 8, searchDepth: 32 })
      .expect(200);
    expect(await countRows('user_rag_settings', 'user_id = $1', [user.id])).toBe(1);

    await agent.delete('/api/auth/me').send({ confirm: 'DELETE' }).expect(204);
    for (const table of [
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
      'sessions',
    ]) {
      expect(await countRows(table, 'user_id = $1', [user.id]), table).toBe(0);
    }
    expect(await countRows('users', 'id = $1', [user.id])).toBe(0);
  });
});
