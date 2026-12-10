import { Router, type RequestHandler } from 'express';
import { getUser } from '../auth/middleware.js';
import { withTenant } from '../db/pool.js';
import { idParam, parseBody } from '../lib/validation.js';
import { handleSendMessage, type ChatDeps } from '../services/chat.js';
import {
  createConversation,
  createConversationSchema,
  deleteConversation,
  getConversationDetail,
  listConversations,
  updateConversation,
  updateConversationSchema,
} from '../services/conversations.js';

export function conversationsRouter(deps: ChatDeps, messageLimiter: RequestHandler): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const user = getUser(req);
    res.json(await withTenant(user.id, (tx) => listConversations(tx)));
  });

  router.post('/', async (req, res) => {
    const user = getUser(req);
    const input = parseBody(createConversationSchema, req.body);
    res.status(201).json(await withTenant(user.id, (tx) => createConversation(tx, input)));
  });

  router.get('/:id', async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Conversation');
    res.json(await withTenant(user.id, (tx) => getConversationDetail(tx, id)));
  });

  router.patch('/:id', async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Conversation');
    const input = parseBody(updateConversationSchema, req.body);
    res.json(await withTenant(user.id, (tx) => updateConversation(tx, id, input)));
  });

  router.delete('/:id', async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Conversation');
    await withTenant(user.id, (tx) => deleteConversation(tx, id));
    res.status(204).end();
  });

  router.post('/:id/messages', messageLimiter, async (req, res) => {
    const user = getUser(req);
    const id = idParam(req.params.id, 'Conversation');
    await handleSendMessage(req, res, deps, user, id);
  });

  return router;
}
