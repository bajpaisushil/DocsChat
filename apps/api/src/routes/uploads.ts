import express, { Router, type RequestHandler } from 'express';
import { getUser } from '../auth/middleware.js';
import type { AppDeps } from '../deps-types.js';
import { badRequest } from '../lib/errors.js';
import { idParam, parseBody } from '../lib/validation.js';
import {
  PART_SIZE,
  abortUpload,
  completeUpload,
  createUpload,
  createUploadSchema,
  savePart,
} from '../services/uploads.js';

export function uploadsRouter(deps: Pick<AppDeps, 'ingest' | 'kickJobs'>, uploadLimiter: RequestHandler): Router {
  const router = Router();

  router.post('/', uploadLimiter, async (req, res) => {
    const user = getUser(req);
    const input = parseBody(createUploadSchema, req.body);
    res.status(201).json(await createUpload(user.id, input));
  });

  // Raw bytes only on this route, capped at one part.
  router.put(
    '/:id/parts/:n',
    express.raw({ type: () => true, limit: PART_SIZE }),
    async (req, res) => {
      const user = getUser(req);
      const id = idParam(req.params.id, 'Upload');
      if (!/^\d{1,6}$/.test(req.params.n)) throw badRequest('Part number must be a non-negative integer.');
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) throw badRequest('The part is empty.');
      await savePart(user.id, id, Number.parseInt(req.params.n, 10), body);
      res.status(204).end();
    },
  );

  router.post('/:id/complete', async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Upload');
    res.json(await completeUpload(user.id, id, deps));
  });

  router.delete('/:id', async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Upload');
    await abortUpload(user.id, id);
    res.status(204).end();
  });

  return router;
}
