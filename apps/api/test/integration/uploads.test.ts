import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ApiErrorBody,
  CompleteUploadResponse,
  CreateUploadResponse,
  DocumentDTO,
  MatchDocumentResponse,
} from '@docschat/shared';
import { PART_SIZE } from '../../src/services/uploads.js';
import { closeDatabase, countRows, resetDatabase, systemDb } from './helpers/db.js';
import { buildApp, sha256Hex, signup, textFile, uploadFile, type Agent } from './helpers/http.js';

const { app } = buildApp();
let agent: Agent;

beforeAll(async () => {
  await resetDatabase();
  ({ agent } = await signup(app));
});
afterAll(closeDatabase);

function code(body: unknown): string | undefined {
  return (body as ApiErrorBody).error?.code;
}

describe('chunked uploads', () => {
  it('uploads a multi-part file, recomputes SHA-256 and queues an ingestion job in the same step', async () => {
    // 3 MiB parts → this file needs 3 parts (two full, one short).
    const line = 'Quarterly revenue grew in every region. '.repeat(20) + '\n\n';
    const content = textFile(line.repeat(Math.ceil((PART_SIZE * 2 + 1000) / line.length)));

    const result = await uploadFile(agent, 'Q3 Report v2.txt', content);
    expect(result.created.partSize).toBe(PART_SIZE);
    expect(result.created.totalParts).toBe(3);
    expect(result.created.versionNumber).toBe(1);
    expect(result.completeStatus).toBe(200);

    const doc = (result.completeBody as CompleteUploadResponse).document;
    expect(doc.title).toBe('Q3 Report v2');
    expect(doc.current).toBeNull();
    expect(doc.pending).toMatchObject({ status: 'queued', stage: 'queued', fileKind: 'txt', sizeBytes: content.length });
    expect(doc.versionCount).toBe(1);

    const { rows } = await systemDb.query<{ sha256: string; mime_type: string }>(
      'SELECT sha256, mime_type FROM document_versions WHERE id = $1',
      [result.created.uploadId],
    );
    expect(rows[0]?.sha256).toBe(sha256Hex(content));
    expect(rows[0]?.mime_type).toBe('text/plain; charset=utf-8');
    expect(await countRows('jobs', "version_id = $1 AND status = 'queued'", [result.created.uploadId])).toBe(1);
    expect(await countRows('file_parts', 'version_id = $1', [result.created.uploadId])).toBe(3);

    // Completing again is idempotent.
    const again = await agent.post(`/api/uploads/${result.created.uploadId}/complete`).expect(200);
    expect((again.body as CompleteUploadResponse).document.id).toBe(doc.id);
    expect(await countRows('jobs', 'version_id = $1', [result.created.uploadId])).toBe(1);
  });

  it('rejects unsupported and legacy extensions with 415 and oversize files with 413', async () => {
    const base = { sizeBytes: 10, mimeType: 'application/octet-stream', sha256: 'a'.repeat(64) };
    const legacy = await agent.post('/api/uploads').send({ ...base, filename: 'old.doc' }).expect(415);
    expect((legacy.body as ApiErrorBody).error.message).toMatch(/\.docx/);
    await agent.post('/api/uploads').send({ ...base, filename: 'sheet.xls' }).expect(415);
    await agent.post('/api/uploads').send({ ...base, filename: 'slides.pptx' }).expect(415);
    const big = await agent
      .post('/api/uploads')
      .send({ ...base, filename: 'huge.pdf', sizeBytes: 51 * 1024 * 1024 })
      .expect(413);
    expect(code(big.body)).toBe('payload_too_large');
    await agent.post('/api/uploads').send({ ...base, filename: 'x.txt', sha256: 'nothex' }).expect(400);
  });

  it('detects exact duplicates of a ready version (409 duplicate_document) and removes the new upload', async () => {
    const content = textFile('# Policy\n\nEmployees get 25 days of leave.\n');
    const first = await uploadFile(agent, 'policy.txt', content);
    const docId = (first.completeBody as CompleteUploadResponse).document.id;
    // Pretend it was processed.
    await systemDb.query(`UPDATE document_versions SET status = 'ready' WHERE id = $1`, [first.created.uploadId]);
    await systemDb.query('UPDATE documents SET current_version_id = $2 WHERE id = $1', [docId, first.created.uploadId]);

    const match = await agent
      .post('/api/documents/match')
      .send({ filename: 'policy (1).txt', sha256: sha256Hex(content), sizeBytes: content.length })
      .expect(200);
    expect((match.body as MatchDocumentResponse).duplicate?.id).toBe(docId);

    const second = await uploadFile(agent, 'policy copy.txt', content);
    expect(second.completeStatus).toBe(409);
    const err = second.completeBody as ApiErrorBody;
    expect(err.error.code).toBe('duplicate_document');
    expect(err.error.details).toEqual({ documentId: docId });
    expect(await countRows('document_versions', 'id = $1', [second.created.uploadId])).toBe(0);
    expect(await countRows('documents', 'id = $1', [second.created.documentId])).toBe(0);
  });

  it('suggests a version candidate by normalised filename', async () => {
    const content = textFile('Brand new bytes for the employee handbook.');
    const first = await uploadFile(agent, 'Employee_Handbook_2023-01-15_FINAL.txt', content);
    const docId = (first.completeBody as CompleteUploadResponse).document.id;
    const other = textFile('Different bytes entirely, the 2024 edition.');
    const match = await agent
      .post('/api/documents/match')
      .send({ filename: 'employee handbook v2 (draft).txt', sha256: sha256Hex(other), sizeBytes: other.length })
      .expect(200);
    const body = match.body as MatchDocumentResponse;
    expect(body.duplicate).toBeNull();
    expect(body.versionCandidate?.id).toBe(docId);

    const unrelated = await agent
      .post('/api/documents/match')
      .send({ filename: 'travel-expenses.csv', sha256: sha256Hex(other), sizeBytes: other.length })
      .expect(200);
    expect((unrelated.body as MatchDocumentResponse).versionCandidate).toBeNull();
  });

  it('rejects bytes that do not match the extension (415) and deletes the version', async () => {
    const fakePdf = textFile('This is plain text pretending to be a PDF.');
    const res = await uploadFile(agent, 'contract.pdf', fakePdf);
    expect(res.completeStatus).toBe(415);
    expect(code(res.completeBody)).toBe('unsupported_file_type');
    expect(await countRows('document_versions', 'id = $1', [res.created.uploadId])).toBe(0);
    expect(await countRows('documents', 'id = $1', [res.created.documentId])).toBe(0);
    expect(await countRows('file_parts', 'version_id = $1', [res.created.uploadId])).toBe(0);
  });

  it('reports missing parts as upload_incomplete and keeps the upload resumable', async () => {
    const content = Buffer.alloc(PART_SIZE + 10, 'a');
    const res = await uploadFile(agent, 'long.txt', content, { skipParts: [1] });
    expect(res.completeStatus).toBe(400);
    const err = res.completeBody as ApiErrorBody;
    expect(err.error.code).toBe('upload_incomplete');
    expect(err.error.details).toMatchObject({ missingParts: [1] });

    // The client can send the missing part and complete.
    await agent
      .put(`/api/uploads/${res.created.uploadId}/parts/1`)
      .set('Content-Type', 'application/octet-stream')
      .send(content.subarray(PART_SIZE))
      .expect(204);
    await agent.post(`/api/uploads/${res.created.uploadId}/complete`).expect(200);
  });

  it('validates part numbers and sizes', async () => {
    const created = await agent
      .post('/api/uploads')
      .send({ filename: 'small.txt', sizeBytes: 5, mimeType: 'text/plain', sha256: 'b'.repeat(64) })
      .expect(201);
    const up = created.body as CreateUploadResponse;
    const put = (n: string, body: Buffer) =>
      agent.put(`/api/uploads/${up.uploadId}/parts/${n}`).set('Content-Type', 'application/octet-stream').send(body);
    await put('1', Buffer.from('hello')).expect(400);
    await put('0', Buffer.from('toolong')).expect(400);
    await put('-1', Buffer.from('hello')).expect(400);
    const tooBig = await put('0', Buffer.alloc(PART_SIZE + 1, 'x')).expect(413);
    expect(code(tooBig.body)).toBe('payload_too_large');
    await put('0', Buffer.from('hello')).expect(204);
  });

  it('aborts an upload and removes its document', async () => {
    const created = await agent
      .post('/api/uploads')
      .send({ filename: 'abort-me.txt', sizeBytes: 5, mimeType: 'text/plain', sha256: 'c'.repeat(64) })
      .expect(201);
    const up = created.body as CreateUploadResponse;
    await agent.delete(`/api/uploads/${up.uploadId}`).expect(204);
    expect(await countRows('documents', 'id = $1', [up.documentId])).toBe(0);
    await agent.delete(`/api/uploads/${up.uploadId}`).expect(404);
  });

  it('creates a new version of an existing document when documentId is given', async () => {
    const v1 = await uploadFile(agent, 'notes.md', textFile('# Notes\n\nFirst draft.'));
    const docId = v1.created.documentId;
    const v2 = await uploadFile(agent, 'notes-v2.md', textFile('# Notes\n\nSecond draft.'), { documentId: docId });
    expect(v2.created.documentId).toBe(docId);
    expect(v2.created.versionNumber).toBe(2);
    const doc = (v2.completeBody as CompleteUploadResponse).document;
    expect(doc.versionCount).toBe(2);
    expect(doc.pending?.versionNumber).toBe(2);

    const list = await agent.get('/api/documents').expect(200);
    const ids = (list.body as DocumentDTO[]).map((d) => d.id);
    expect(ids[0]).toBe(docId); // newest activity first
  });
});
