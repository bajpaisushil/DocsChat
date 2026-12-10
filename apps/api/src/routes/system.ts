import { Router } from 'express';
import type { PullEvent, SystemStatusDTO } from '@docschat/shared';
import { z } from 'zod';
import { getUser } from '../auth/middleware.js';
import { config } from '../config.js';
import type { AppDeps } from '../deps-types.js';
import { badRequest, forbidden } from '../lib/errors.js';
import { ALLOWED_KINDS } from '../lib/files.js';
import { openSse } from '../lib/sse.js';
import { parseBody } from '../lib/validation.js';
import { logger } from '../logger.js';
import { loadUserLlmOptions } from '../settings/ai-settings.js';

const modelBody = z.object({ model: z.string().trim().min(1, 'Choose a model').max(200) });

type SystemDeps = Pick<AppDeps, 'chain' | 'embedder' | 'reranker' | 'localLlm'>;

export async function buildSystemStatus(deps: SystemDeps, userId: string, privacyMode: 'standard' | 'local_only'): Promise<SystemStatusDTO> {
  const llm = await loadUserLlmOptions(userId, privacyMode);
  const [providers, localLlm] = await Promise.all([deps.chain.status(llm), deps.localLlm.status()]);
  const embeddingModel =
    deps.embedder?.id ?? (config.EMBEDDINGS_PROVIDER === 'openai' ? config.OPENAI_EMBEDDING_MODEL : config.EMBEDDING_MODEL);
  return {
    deployment: config.DEPLOYMENT,
    providers,
    localLlm,
    embeddings: {
      provider: config.EMBEDDINGS_PROVIDER,
      model: embeddingModel,
      ready: deps.embedder?.isReady() ?? false,
    },
    reranker: {
      enabled: config.RERANK_ENABLED && deps.reranker !== null,
      model: deps.reranker?.id ?? config.RERANKER_MODEL,
      ready: deps.reranker?.isReady() ?? false,
    },
    ocr: { enabled: config.OCR_ENABLED },
    limits: { maxUploadMb: config.MAX_UPLOAD_MB, allowedKinds: [...ALLOWED_KINDS] },
  };
}

function assertLocalModelAdminAllowed(): void {
  if (!config.LOCAL_LLM_ENABLED) throw forbidden('A local AI model is not available on this server.');
  if (!config.ALLOW_MODEL_INSTALL) throw forbidden('Installing local models is turned off on this server.');
}

export function systemRouter(deps: SystemDeps): Router {
  const router = Router();

  router.get('/status', async (req, res) => {
    const user = getUser(req);
    res.json(await buildSystemStatus(deps, user.id, user.privacyMode));
  });

  router.post('/local-model/pull', async (req, res) => {
    assertLocalModelAdminAllowed();
    const { model } = parseBody(modelBody, req.body);
    if (!deps.localLlm.options.some((o) => o.name === model)) {
      throw badRequest('That model is not one of the models offered for installation.');
    }
    const sse = openSse<PullEvent>(req, res);
    let finished = false;
    const send = (event: PullEvent) => {
      if (event.type !== 'progress') finished = true;
      sse.send(event);
    };
    try {
      await deps.localLlm.pull(model, send, sse.signal);
      if (!finished && !sse.signal.aborted) send({ type: 'done', model });
    } catch (err) {
      logger.warn({ model, err: err instanceof Error ? err.name : 'unknown' }, 'local model pull failed');
      if (!finished) send({ type: 'error', message: 'The download failed. Check the server can reach the internet and try again.' });
    }
    sse.close();
  });

  router.post('/local-model/active', async (req, res) => {
    if (!config.LOCAL_LLM_ENABLED) throw forbidden('A local AI model is not available on this server.');
    const { model } = parseBody(modelBody, req.body);
    const status = await deps.localLlm.status();
    if (!status.installedModels.includes(model)) {
      throw badRequest('That model is not installed yet. Install it first.');
    }
    res.json(await deps.localLlm.setActive(model));
  });

  return router;
}
