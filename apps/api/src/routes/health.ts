import { Router } from 'express';
import { systemDb } from '../db/pool.js';

export function healthRouter(): Router {
  const router = Router();
  router.get('/', async (_req, res) => {
    try {
      await systemDb.query('SELECT 1');
      res.json({ ok: true, db: true });
    } catch {
      res.status(503).json({ ok: false, db: false });
    }
  });
  return router;
}
