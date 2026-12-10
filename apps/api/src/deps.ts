import { config } from './config.js';
import type { AppDeps, IngestFns, LocalLlmAdmin } from './deps-types.js';
import { chunkDocument } from './ingest/chunker.js';
import { detectFileKind } from './ingest/detect.js';
import { detectPromptInjection } from './ingest/injection.js';
import { prefetchOcrData } from './ingest/ocr.js';
import { buildOverview, extractiveOverview } from './ingest/overview.js';
import { parseDocument } from './ingest/parse.js';
import { createJobRunner } from './jobs/runner.js';
import { getLlmChain } from './llm/chain.js';
import { SUGGESTED_MODELS } from './llm/labels.js';
import { LOCAL_MODEL_OPTIONS, localLlmStatus, pullModel, setActiveLocalModel } from './llm/ollama-admin.js';
import { logger } from './logger.js';
import { getEmbedder } from './ml/embedder.js';
import { getReranker } from './ml/reranker.js';
import { warmupModels } from './ml/runtime.js';
import { answerQuestion } from './rag/answer.js';

/**
 * Composition root: the ONLY module that imports the concrete ML / LLM / ingest / RAG
 * implementations. Everything else depends on the contracts in AppDeps.
 */
export function createDeps(): AppDeps {
  const ingest: IngestFns = {
    detectFileKind,
    parseDocument,
    chunkDocument,
    detectPromptInjection,
    buildOverview,
    extractiveOverview,
  };
  const localLlm: LocalLlmAdmin = {
    status: () => localLlmStatus(),
    pull: (model, onEvent, signal) => pullModel(model, onEvent, signal),
    setActive: async (model) => {
      await setActiveLocalModel(model);
      return localLlmStatus();
    },
    options: [...LOCAL_MODEL_OPTIONS],
  };
  const base = {
    chain: getLlmChain(),
    embedder: getEmbedder(),
    reranker: config.RERANK_ENABLED ? getReranker() : null,
    answerQuestion,
    ingest,
    localLlm,
    suggestedModels: {
      anthropic: [...SUGGESTED_MODELS.anthropic],
      openai: [...SUGGESTED_MODELS.openai],
      xai: [...SUGGESTED_MODELS.xai],
      groq: [...SUGGESTED_MODELS.groq],
    },
  };
  const runner = createJobRunner(base);
  return {
    ...base,
    kickJobs: () => {
      if (config.JOB_RUNNER === 'inline') runner.kick();
    },
  };
}

/** Load the embedding/reranker models and OCR data in the background; failures only degrade. */
export async function warmup(): Promise<void> {
  const started = Date.now();
  const results = await Promise.allSettled([warmupModels(), config.OCR_ENABLED ? prefetchOcrData() : Promise.resolve()]);
  for (const r of results) {
    if (r.status === 'rejected') {
      logger.warn({ err: r.reason instanceof Error ? r.reason.message : 'unknown' }, 'warmup step failed');
    }
  }
  logger.info({ ms: Date.now() - started }, 'warmup finished');
}
