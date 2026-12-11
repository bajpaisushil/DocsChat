import type { DocumentDTO, DocumentDetailDTO, MatchDocumentResponse } from '@docschat/shared';
import type { TenantTx } from '../db/pool.js';
import { conflict, notFound } from '../lib/errors.js';
import { VERSION_MATCH_THRESHOLD, nameKeySimilarity, normalizeDocumentName } from '../lib/names.js';
import {
  VERSION_COLUMNS,
  toDocumentDTO,
  toOverview,
  toVersionDTO,
  type DocumentRow,
  type VersionRow,
} from './dto.js';

/* All functions here take a TenantTx: row-level security scopes every statement to one user. */

const DOCUMENT_COLUMNS = 'd.id, d.title, d.current_version_id, d.created_at, d.updated_at';

async function versionsFor(tx: TenantTx, documentIds: string[]): Promise<Map<string, VersionRow[]>> {
  const byDoc = new Map<string, VersionRow[]>();
  if (documentIds.length === 0) return byDoc;
  const { rows } = await tx.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM document_versions v
      WHERE v.document_id = ANY($1::uuid[]) ORDER BY v.version_number DESC`,
    [documentIds],
  );
  for (const row of rows) {
    const list = byDoc.get(row.document_id);
    if (list) list.push(row);
    else byDoc.set(row.document_id, [row]);
  }
  return byDoc;
}

/** All of the user's documents (newest activity first), or just `ids` in that order. */
export async function listDocuments(tx: TenantTx, ids?: string[]): Promise<DocumentDTO[]> {
  const { rows } = ids
    ? await tx.query<DocumentRow>(
        `SELECT ${DOCUMENT_COLUMNS} FROM documents d WHERE d.id = ANY($1::uuid[])
          ORDER BY d.updated_at DESC, d.created_at DESC`,
        [ids],
      )
    : await tx.query<DocumentRow>(
        `SELECT ${DOCUMENT_COLUMNS} FROM documents d ORDER BY d.updated_at DESC, d.created_at DESC`,
      );
  const versions = await versionsFor(
    tx,
    rows.map((r) => r.id),
  );
  return rows.map((doc) => toDocumentDTO(doc, versions.get(doc.id) ?? []));
}

export async function getDocument(tx: TenantTx, id: string): Promise<DocumentDTO> {
  const [doc] = await listDocuments(tx, [id]);
  if (!doc) throw notFound('Document');
  return doc;
}

export async function getDocumentDetail(tx: TenantTx, id: string): Promise<DocumentDetailDTO> {
  const { rows } = await tx.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM documents d WHERE d.id = $1`, [id]);
  const doc = rows[0];
  if (!doc) throw notFound('Document');
  const versions = (await versionsFor(tx, [id])).get(id) ?? [];
  let overview = null;
  if (doc.current_version_id) {
    const res = await tx.query<{ overview: unknown }>('SELECT overview FROM document_versions WHERE id = $1', [
      doc.current_version_id,
    ]);
    overview = toOverview(res.rows[0]?.overview);
  }
  return {
    ...toDocumentDTO(doc, versions),
    overview,
    versions: versions.map(toVersionDTO),
  };
}

/** True when the user has work the job runner should pick up (queued, or running but stale). */
export async function hasPendingWork(tx: TenantTx): Promise<boolean> {
  const { rows } = await tx.query<{ pending: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM jobs
        WHERE (status = 'queued' AND run_after <= now())
           OR (status = 'running' AND heartbeat_at < now() - interval '90 seconds')
     ) AS pending`,
  );
  return rows[0]?.pending ?? false;
}

/**
 * Before uploading: exact duplicate (same bytes, any processed version) and a likely
 * "new version of" candidate by normalised filename.
 */
export async function matchDocument(
  tx: TenantTx,
  input: { filename: string; sha256: string },
): Promise<MatchDocumentResponse> {
  const dup = await tx.query<{ document_id: string }>(
    `SELECT v.document_id FROM document_versions v
      WHERE v.sha256 = $1 AND v.status IN ('queued', 'processing', 'ready', 'superseded')
      ORDER BY (v.status = 'ready') DESC, v.created_at DESC LIMIT 1`,
    [input.sha256.toLowerCase()],
  );
  const duplicateId = dup.rows[0]?.document_id ?? null;

  const key = normalizeDocumentName(input.filename);
  const docs = await tx.query<{ id: string; name_key: string; updated_at: Date }>(
    'SELECT id, name_key, updated_at FROM documents ORDER BY updated_at DESC',
  );
  // Most similar name wins; ties go to the most recently updated document (rows are ordered so).
  let candidateId: string | null = null;
  let candidateScore = 0;
  for (const doc of docs.rows) {
    if (doc.id === duplicateId) continue;
    const score = nameKeySimilarity(key, doc.name_key);
    if (score >= VERSION_MATCH_THRESHOLD && score > candidateScore) {
      candidateId = doc.id;
      candidateScore = score;
    }
  }

  const ids = [duplicateId, candidateId].filter((x): x is string => x !== null);
  const dtos = ids.length ? await listDocuments(tx, ids) : [];
  return {
    duplicate: dtos.find((d) => d.id === duplicateId) ?? null,
    versionCandidate: dtos.find((d) => d.id === candidateId) ?? null,
  };
}

/**
 * Redacts every assistant answer that cited the given document (or version): content and
 * verification are purged and ALL of the message's citation snapshots are deleted.
 */
async function redactAnswersCiting(tx: TenantTx, column: 'document_id' | 'version_id', id: string): Promise<number> {
  const { rows } = await tx.query<{ id: string }>(
    `UPDATE messages SET content = '', status = 'redacted', verification = NULL
      WHERE id IN (SELECT DISTINCT message_id FROM message_citations WHERE ${column} = $1)
      RETURNING id`,
    [id],
  );
  if (rows.length) {
    await tx.query('DELETE FROM message_citations WHERE message_id = ANY($1::uuid[])', [rows.map((r) => r.id)]);
  }
  return rows.length;
}

/** Deletes a document with everything derived from it (one transaction — the caller's). */
export async function deleteDocument(tx: TenantTx, id: string): Promise<void> {
  // Lock first: an answer being saved concurrently either commits before this (and is then
  // redacted here) or waits and finds the document gone.
  const lock = await tx.query('SELECT id FROM documents WHERE id = $1 FOR UPDATE', [id]);
  if (!lock.rowCount) throw notFound('Document');
  await redactAnswersCiting(tx, 'document_id', id);
  await tx.query('DELETE FROM documents WHERE id = $1', [id]);
  await tx.query(
    `UPDATE conversations SET document_ids = array_remove(document_ids, $1::uuid)
      WHERE $1::uuid = ANY(document_ids)`,
    [id],
  );
}

/** Deletes one non-current version (and the document too if that was its last version). */
export async function deleteVersion(tx: TenantTx, documentId: string, versionId: string): Promise<void> {
  const doc = await tx.query<{ current_version_id: string | null }>(
    'SELECT current_version_id FROM documents WHERE id = $1 FOR UPDATE',
    [documentId],
  );
  const docRow = doc.rows[0];
  if (!docRow) throw notFound('Document');
  const version = await tx.query('SELECT id FROM document_versions WHERE id = $1 AND document_id = $2 FOR UPDATE', [
    versionId,
    documentId,
  ]);
  if (!version.rowCount) throw notFound('Version');
  if (docRow.current_version_id === versionId) {
    throw conflict('This is the version answers come from. Delete the whole document instead.');
  }
  await redactAnswersCiting(tx, 'version_id', versionId);
  await tx.query('DELETE FROM document_versions WHERE id = $1', [versionId]);
  const remaining = await tx.query('SELECT 1 FROM document_versions WHERE document_id = $1 LIMIT 1', [documentId]);
  if (!remaining.rowCount) await deleteDocument(tx, documentId);
}

/**
 * Processes the current version's stored file again, as a new version of the same document, so a
 * changed passage size or overlap can be applied without uploading the file again (an identical
 * upload is rejected as a duplicate). Nothing changes for answers until the new version is ready:
 * the usual swap then retires the old version and deletes its passages in one transaction.
 */
export async function reprocessDocument(tx: TenantTx, documentId: string): Promise<void> {
  const doc = await tx.query<{ current_version_id: string | null }>(
    'SELECT current_version_id FROM documents WHERE id = $1 FOR UPDATE',
    [documentId],
  );
  const docRow = doc.rows[0];
  if (!docRow) throw notFound('Document');
  const busy = await tx.query(
    `SELECT 1 FROM document_versions
      WHERE document_id = $1 AND status IN ('queued', 'processing') LIMIT 1`,
    [documentId],
  );
  if (busy.rowCount) {
    throw conflict('A version of this document is still being processed. Try again when it is ready.');
  }
  if (!docRow.current_version_id) {
    throw conflict('This document has no processed version to split again. Upload it again instead.');
  }
  const created = await tx.query<{ id: string }>(
    `INSERT INTO document_versions
       (user_id, document_id, version_number, filename, mime_type, file_kind, size_bytes, sha256, status, stage, progress)
     SELECT v.user_id, v.document_id,
            (SELECT COALESCE(MAX(n.version_number), 0) + 1 FROM document_versions n WHERE n.document_id = v.document_id),
            v.filename, v.mime_type, v.file_kind, v.size_bytes, v.sha256, 'queued', 'queued', 0
       FROM document_versions v
      WHERE v.id = $1 AND v.document_id = $2
     RETURNING id`,
    [docRow.current_version_id, documentId],
  );
  const versionId = created.rows[0]?.id;
  if (!versionId) throw notFound('Document');
  await tx.query(
    `INSERT INTO file_parts (version_id, user_id, part_no, data)
     SELECT $2, user_id, part_no, data FROM file_parts WHERE version_id = $1`,
    [docRow.current_version_id, versionId],
  );
  await tx.query('INSERT INTO jobs (user_id, version_id) VALUES ($1, $2)', [tx.userId, versionId]);
  await tx.query('UPDATE documents SET updated_at = now() WHERE id = $1', [documentId]);
}

/** failed → queued with a fresh job (chunks from an earlier attempt are reused). */
export async function retryVersion(tx: TenantTx, documentId: string, versionId: string): Promise<void> {
  const { rows } = await tx.query<{ status: string }>(
    'SELECT status FROM document_versions WHERE id = $1 AND document_id = $2 FOR UPDATE',
    [versionId, documentId],
  );
  const row = rows[0];
  if (!row) throw notFound('Version');
  if (row.status !== 'failed') throw conflict('Only a version that failed to process can be retried.');
  await tx.query(
    `UPDATE document_versions SET status = 'queued', stage = 'queued', progress = 0, error = NULL WHERE id = $1`,
    [versionId],
  );
  await tx.query('DELETE FROM jobs WHERE version_id = $1', [versionId]);
  await tx.query('INSERT INTO jobs (user_id, version_id) VALUES ($1, $2)', [tx.userId, versionId]);
  await tx.query('UPDATE documents SET updated_at = now() WHERE id = $1', [documentId]);
}
