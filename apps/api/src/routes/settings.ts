import { Router, type RequestHandler } from 'express';
import type { CloudProviderId } from '@docschat/shared';
import { z } from 'zod';
import { getUser } from '../auth/middleware.js';
import type { AppDeps } from '../deps-types.js';
import { notFound } from '../lib/errors.js';
import { parseBody } from '../lib/validation.js';
import {
  deleteProviderKey,
  getAiSettings,
  isCloudProvider,
  providerOrderSchema,
  saveProviderKey,
  saveProviderKeySchema,
  saveProviderOrder,
  testProviderKey,
  testProviderKeySchema,
} from '../settings/ai-settings.js';
import { getRagSettings, ragSettingsSchema, resetRagSettings, saveRagSettings } from '../settings/rag-settings.js';

function providerParam(value: string | string[] | undefined): CloudProviderId {
  if (typeof value !== 'string' || !isCloudProvider(value)) throw notFound('Provider');
  return value;
}

const orderBody = z.object({ order: providerOrderSchema });

export function settingsRouter(deps: Pick<AppDeps, 'chain' | 'suggestedModels'>, keyTestLimiter: RequestHandler): Router {
  const router = Router();

  router.get('/ai', async (req, res) => {
    const user = getUser(req);
    res.json(await getAiSettings(user.id, deps.suggestedModels));
  });

  router.put('/ai/providers/:provider', keyTestLimiter, async (req, res) => {
    const user = getUser(req);
    const provider = providerParam(req.params.provider);
    const input = parseBody(saveProviderKeySchema, req.body);
    res.json(await saveProviderKey(user.id, provider, input, deps.chain, deps.suggestedModels));
  });

  router.post('/ai/providers/:provider/test', keyTestLimiter, async (req, res) => {
    const user = getUser(req);
    const provider = providerParam(req.params.provider);
    const input = parseBody(testProviderKeySchema, req.body);
    res.json(await testProviderKey(user.id, provider, input, deps.chain));
  });

  router.delete('/ai/providers/:provider', async (req, res) => {
    const user = getUser(req);
    const provider = providerParam(req.params.provider);
    await deleteProviderKey(user.id, provider);
    res.status(204).end();
  });

  router.put('/ai/order', async (req, res) => {
    const user = getUser(req);
    const { order } = parseBody(orderBody, req.body);
    await saveProviderOrder(user.id, order);
    res.json(await getAiSettings(user.id, deps.suggestedModels));
  });

  // Search settings: passage size and overlap (used when a document is processed), passages per
  // answer and search depth (used on the next question).
  router.get('/rag', async (req, res) => {
    const user = getUser(req);
    res.json(await getRagSettings(user.id));
  });

  router.put('/rag', async (req, res) => {
    const user = getUser(req);
    const input = parseBody(ragSettingsSchema, req.body);
    res.json(await saveRagSettings(user.id, input));
  });

  router.delete('/rag', async (req, res) => {
    const user = getUser(req);
    await resetRagSettings(user.id);
    res.status(204).end();
  });

  return router;
}
