import { Router, type RequestHandler } from 'express';
import { getUser } from '../auth/middleware.js';
import { config } from '../config.js';
import { withTenant } from '../db/pool.js';
import type { AppDeps } from '../deps-types.js';
import { conflict, notFound } from '../lib/errors.js';
import { inlineContentDisposition } from '../lib/files.js';
import { idParam, parseBody } from '../lib/validation.js';
import { logger } from '../logger.js';
import {
  deleteDocument,
  deleteVersion,
  getDocument,
  getDocumentDetail,
  hasPendingWork,
  listDocuments,
  matchDocument,
  reprocessDocument,
  retryVersion,
} from '../services/documents.js';
import { matchDocumentSchema } from '../services/uploads.js';

export function documentsRouter(deps: Pick<AppDeps, 'kickJobs'>, processingLimiter: RequestHandler): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const user = getUser(req);
    const { docs, pending } = await withTenant(user.id, async (tx) => ({
      docs: await listDocuments(tx),
      pending: config.JOB_RUNNER === 'inline' ? await hasPendingWork(tx) : false,
    }));
    if (pending) deps.kickJobs();
    res.json(docs);
  });

  router.post('/match', async (req, res) => {
    const user = getUser(req);
    const input = parseBody(matchDocumentSchema, req.body);
    res.json(await withTenant(user.id, (tx) => matchDocument(tx, input)));
  });

  router.get('/:id', async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Document');
    res.json(await withTenant(user.id, (tx) => getDocumentDetail(tx, id)));
  });

  router.delete('/:id', async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Document');
    await withTenant(user.id, (tx) => deleteDocument(tx, id));
    logger.info({ documentId: id }, 'document deleted');
    res.status(204).end();
  });

  router.delete('/:id/versions/:vid', async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Document');
    const vid = idParam(req.params.vid, 'Version');
    await withTenant(user.id, (tx) => deleteVersion(tx, id, vid));
    res.status(204).end();
  });

  /** Split the current version's file again with the user's current search settings. */
  router.post('/:id/reprocess', processingLimiter, async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Document');
    const doc = await withTenant(user.id, async (tx) => {
      await reprocessDocument(tx, id);
      return getDocument(tx, id);
    });
    deps.kickJobs();
    logger.info({ documentId: id }, 'document queued to be split again');
    res.json(doc);
  });

  router.post('/:id/versions/:vid/retry', async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Document');
    const vid = idParam(req.params.vid, 'Version');
    const doc = await withTenant(user.id, async (tx) => {
      await retryVersion(tx, id, vid);
      return getDocument(tx, id);
    });
    deps.kickJobs();
    res.json(doc);
  });

  /** The original file, streamed part by part (each part read in its own short transaction). */
  router.get('/:id/versions/:vid/file', async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Document');
    const vid = idParam(req.params.vid, 'Version');
    const meta = await withTenant(user.id, async (tx) => {
      const { rows } = await tx.query<{ filename: string; mime_type: string; size_bytes: number; status: string }>(
        'SELECT filename, mime_type, size_bytes, status FROM document_versions WHERE id = $1 AND document_id = $2',
        [vid, id],
      );
      const row = rows[0];
      if (!row) throw notFound('Version');
      const parts = await tx.query<{ part_no: number }>(
        'SELECT part_no FROM file_parts WHERE version_id = $1 ORDER BY part_no',
        [vid],
      );
      return { ...row, parts: parts.rows.map((p) => p.part_no) };
    });
    if (meta.status === 'uploading') throw conflict('This file has not finished uploading.');

    res.status(200);
    res.setHeader('Content-Type', meta.mime_type);
    res.setHeader('Content-Length', String(meta.size_bytes));
    res.setHeader('Content-Disposition', inlineContentDisposition(meta.filename));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    let sent = 0;
    for (const partNo of meta.parts) {
      if (res.destroyed) return;
      const data = await withTenant(user.id, async (tx) => {
        const { rows } = await tx.query<{ data: Buffer }>(
          'SELECT data FROM file_parts WHERE version_id = $1 AND part_no = $2',
          [vid, partNo],
        );
        return rows[0]?.data ?? null;
      });
      if (!data) {
        // Deleted while streaming: cut the response short rather than send a corrupt file.
        res.destroy();
        return;
      }
      sent += data.length;
      if (!res.write(data)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.on('drain', done);
          res.on('close', done);
        });
      }
    }
    if (sent !== meta.size_bytes) {
      res.destroy();
      return;
    }
    res.end();
  });

  return router;
}
