import { createHash } from 'node:crypto';
import type { CompleteUploadResponse, CreateUploadResponse } from '@docschat/shared';
import { z } from 'zod';
import { config } from '../config.js';
import { withTenant, type TenantTx } from '../db/pool.js';
import type { AppDeps } from '../deps-types.js';
import { HttpError, badRequest, conflict, notFound, payloadTooLarge, unsupportedFileType } from '../lib/errors.js';
import { kindFromFilename, mimeTypeFor } from '../lib/files.js';
import { normalizeDocumentName, stripExtension } from '../lib/names.js';
import { uuidString } from '../lib/validation.js';
import { getDocument } from './documents.js';

/** Bytes per part: small enough for serverless body limits (4.5 MB on Vercel). */
export const PART_SIZE = 3 * 1024 * 1024;

export function totalPartsFor(sizeBytes: number): number {
  return Math.max(1, Math.ceil(sizeBytes / PART_SIZE));
}

/** Exact byte length part `partNo` must have (every part is full except the last). */
export function expectedPartLength(sizeBytes: number, partNo: number): number {
  const total = totalPartsFor(sizeBytes);
  return partNo < total - 1 ? PART_SIZE : sizeBytes - PART_SIZE * (total - 1);
}

const filenameField = z
  .string()
  .transform((s) => s.replace(/^.*[\\/]/, '').replace(/\p{Cc}/gu, '').trim())
  .pipe(z.string().min(1, 'File name is required').max(255, 'File name is too long'));

export const sha256Field = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{64}$/, 'Must be a hex SHA-256')
  .transform((s) => s.toLowerCase());

export const createUploadSchema = z.object({
  filename: filenameField,
  sizeBytes: z.number().int('Size must be a whole number').positive('The file is empty'),
  mimeType: z.string().trim().max(200).default('application/octet-stream'),
  sha256: sha256Field,
  documentId: uuidString.optional(),
});

export const matchDocumentSchema = z.object({
  filename: filenameField,
  sha256: sha256Field,
  sizeBytes: z.number().int().nonnegative(),
});

async function deleteVersionAndOrphanDocument(tx: TenantTx, versionId: string, documentId: string): Promise<void> {
  await tx.query('DELETE FROM document_versions WHERE id = $1', [versionId]);
  await tx.query(
    `DELETE FROM documents d WHERE d.id = $1
        AND NOT EXISTS (SELECT 1 FROM document_versions v WHERE v.document_id = d.id)`,
    [documentId],
  );
}

export async function createUpload(
  userId: string,
  input: z.infer<typeof createUploadSchema>,
): Promise<CreateUploadResponse> {
  const kind = kindFromFilename(input.filename);
  if (input.sizeBytes > config.maxUploadBytes) {
    throw payloadTooLarge(`This file is larger than the ${config.MAX_UPLOAD_MB} MB limit.`);
  }
  return withTenant(userId, async (tx) => {
    let documentId: string;
    let versionNumber: number;
    if (input.documentId) {
      const doc = await tx.query('SELECT id FROM documents WHERE id = $1 FOR UPDATE', [input.documentId]);
      if (!doc.rowCount) throw notFound('Document');
      documentId = input.documentId;
      const max = await tx.query<{ n: number }>(
        'SELECT COALESCE(MAX(version_number), 0)::int AS n FROM document_versions WHERE document_id = $1',
        [documentId],
      );
      versionNumber = (max.rows[0]?.n ?? 0) + 1;
    } else {
      const title = stripExtension(input.filename).trim() || input.filename;
      const doc = await tx.query<{ id: string }>(
        'INSERT INTO documents (user_id, title, name_key) VALUES ($1, $2, $3) RETURNING id',
        [userId, title, normalizeDocumentName(input.filename)],
      );
      documentId = doc.rows[0]?.id ?? '';
      versionNumber = 1;
    }
    const version = await tx.query<{ id: string }>(
      `INSERT INTO document_versions
         (user_id, document_id, version_number, filename, mime_type, file_kind, size_bytes, sha256, status, progress)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'uploading', 0) RETURNING id`,
      [userId, documentId, versionNumber, input.filename, input.mimeType || mimeTypeFor(kind), kind, input.sizeBytes, input.sha256],
    );
    return {
      uploadId: version.rows[0]?.id ?? '',
      documentId,
      versionNumber,
      partSize: PART_SIZE,
      totalParts: totalPartsFor(input.sizeBytes),
    };
  });
}

interface UploadRow {
  id: string;
  document_id: string;
  status: string;
  size_bytes: number;
  filename: string;
}

async function loadUpload(tx: TenantTx, uploadId: string, lock = false): Promise<UploadRow> {
  const { rows } = await tx.query<UploadRow>(
    `SELECT id, document_id, status, size_bytes, filename FROM document_versions WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [uploadId],
  );
  const row = rows[0];
  if (!row) throw notFound('Upload');
  return row;
}

export async function savePart(userId: string, uploadId: string, partNo: number, data: Buffer): Promise<void> {
  await withTenant(userId, async (tx) => {
    const upload = await loadUpload(tx, uploadId);
    if (upload.status !== 'uploading') throw conflict('This upload is already complete.');
    const total = totalPartsFor(upload.size_bytes);
    if (!Number.isInteger(partNo) || partNo < 0 || partNo >= total) {
      throw badRequest(`Part number must be between 0 and ${total - 1}.`);
    }
    const expected = expectedPartLength(upload.size_bytes, partNo);
    if (data.length !== expected) {
      throw badRequest(`Part ${partNo} must be exactly ${expected} bytes (received ${data.length}).`);
    }
    await tx.query(
      `INSERT INTO file_parts (version_id, user_id, part_no, data) VALUES ($1, $2, $3, $4)
       ON CONFLICT (version_id, part_no) DO UPDATE SET data = EXCLUDED.data`,
      [uploadId, userId, partNo, data],
    );
  });
}

type CompleteOutcome = { kind: 'queued' | 'already'; documentId: string } | { kind: 'duplicate'; documentId: string };

/**
 * Verifies the parts, sniffs the real file type, recomputes SHA-256 and — in ONE transaction —
 * either rejects an exact duplicate or queues the version together with its ingestion job.
 */
export async function completeUpload(
  userId: string,
  uploadId: string,
  deps: Pick<AppDeps, 'ingest' | 'kickJobs'>,
): Promise<CompleteUploadResponse> {
  const upload = await withTenant(userId, (tx) => loadUpload(tx, uploadId));
  if (upload.status !== 'uploading') {
    return { document: await withTenant(userId, (tx) => getDocument(tx, upload.document_id)) };
  }

  const parts = await withTenant(userId, async (tx) => {
    const { rows } = await tx.query<{ part_no: number; data: Buffer }>(
      'SELECT part_no, data FROM file_parts WHERE version_id = $1 ORDER BY part_no',
      [uploadId],
    );
    return rows;
  });
  const total = totalPartsFor(upload.size_bytes);
  const present = new Set(parts.map((p) => p.part_no));
  const missingParts = Array.from({ length: total }, (_, i) => i).filter((i) => !present.has(i));
  const receivedBytes = parts.reduce((n, p) => n + p.data.length, 0);
  if (missingParts.length > 0 || receivedBytes !== upload.size_bytes) {
    throw new HttpError(400, 'upload_incomplete', 'Some parts of the file did not arrive. Please upload it again.', {
      missingParts: missingParts.slice(0, 50),
      receivedBytes,
      expectedBytes: upload.size_bytes,
    });
  }

  const bytes = Buffer.concat(parts.map((p) => p.data));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const declaredKind = kindFromFilename(upload.filename);
  const detected = deps.ingest.detectFileKind(bytes, upload.filename);
  if (detected !== declaredKind) {
    await withTenant(userId, async (tx) => {
      const current = await tx.query('SELECT 1 FROM document_versions WHERE id = $1 AND status = $2 FOR UPDATE', [
        uploadId,
        'uploading',
      ]);
      if (current.rowCount) await deleteVersionAndOrphanDocument(tx, uploadId, upload.document_id);
    });
    throw unsupportedFileType(
      `This file's contents don't match a .${declaredKind} file, so it can't be processed. Check that it opens correctly and upload it again.`,
    );
  }

  const outcome = await withTenant<CompleteOutcome>(userId, async (tx) => {
    const locked = await loadUpload(tx, uploadId, true);
    if (locked.status !== 'uploading') return { kind: 'already', documentId: locked.document_id };
    const dup = await tx.query<{ document_id: string }>(
      `SELECT document_id FROM document_versions
        WHERE sha256 = $1 AND status = 'ready' AND id <> $2
        ORDER BY created_at DESC LIMIT 1`,
      [sha256, uploadId],
    );
    const duplicateOf = dup.rows[0]?.document_id;
    if (duplicateOf) {
      await deleteVersionAndOrphanDocument(tx, uploadId, locked.document_id);
      return { kind: 'duplicate', documentId: duplicateOf };
    }
    await tx.query(
      `UPDATE document_versions
          SET sha256 = $2, file_kind = $3, mime_type = $4, status = 'queued', stage = 'queued', progress = 0, error = NULL
        WHERE id = $1`,
      [uploadId, sha256, detected, mimeTypeFor(detected)],
    );
    await tx.query('INSERT INTO jobs (user_id, version_id) VALUES ($1, $2)', [userId, uploadId]);
    await tx.query('UPDATE documents SET updated_at = now() WHERE id = $1', [locked.document_id]);
    return { kind: 'queued', documentId: locked.document_id };
  });

  if (outcome.kind === 'duplicate') {
    throw new HttpError(409, 'duplicate_document', 'You already uploaded this exact file.', {
      documentId: outcome.documentId,
    });
  }
  if (outcome.kind === 'queued') deps.kickJobs();
  return { document: await withTenant(userId, (tx) => getDocument(tx, outcome.documentId)) };
}

export async function abortUpload(userId: string, uploadId: string): Promise<void> {
  await withTenant(userId, async (tx) => {
    const upload = await loadUpload(tx, uploadId, true);
    if (upload.status !== 'uploading') throw conflict('This upload is already complete. Delete the document instead.');
    await deleteVersionAndOrphanDocument(tx, uploadId, upload.document_id);
  });
}
