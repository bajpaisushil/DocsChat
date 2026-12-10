import type { PreTrainedModel, PreTrainedTokenizer } from '@huggingface/transformers';
import { config } from '../config.js';
import {
  createLazyLoader,
  encodeSequence,
  loadTransformers,
  modelLoadOptions,
  pickFloatTensor,
  runInference,
  type TransformersModule,
} from './runtime.js';
import type { Reranker } from './types.js';

/* ================================================================================================
 * Cross-encoder reranker
 *
 * Reads the query and a passage together ("[CLS] query [SEP] passage [SEP]") and returns one raw
 * relevance logit per passage. Runs locally through ONNX, one pair per model call (see runtime.ts),
 * so a score depends only on its own pair: the same pair always gets the same logit, whether it is
 * scored during retrieval or again while verifying an answer.
 * ============================================================================================== */

/**
 * A query longer than this is cut (about 250 tokens) so the passage always keeps at least half of
 * the 512-token window. Real questions and answer sentences are far shorter.
 */
const MAX_QUERY_CHARS = 1_000;

interface LoadedReranker {
  lib: TransformersModule;
  tokenizer: PreTrainedTokenizer;
  model: PreTrainedModel;
}

export function createLocalReranker(modelId: string): Reranker {
  let warmed = false;

  const loader = createLazyLoader<LoadedReranker>(async () => {
    const lib = await loadTransformers();
    const tokenizer = await lib.AutoTokenizer.from_pretrained(modelId);
    const model = await lib.AutoModelForSequenceClassification.from_pretrained(modelId, modelLoadOptions());
    return { lib, tokenizer, model };
  });

  async function scoreOne(loaded: LoadedReranker, query: string, passage: string): Promise<number> {
    const feeds = encodeSequence(loaded.lib, loaded.tokenizer, query, passage);
    const output: unknown = await loaded.model._call(feeds);
    const logits = pickFloatTensor(loaded.lib, output, ['logits']);
    const logit = logits?.data.length === 1 ? logits.data[0] : undefined;
    if (logit === undefined) {
      throw new Error(`Reranker model ${modelId} must return exactly one relevance logit per pair.`);
    }
    return logit;
  }

  return {
    id: modelId,

    async score(query, passages, opts = {}) {
      if (passages.length === 0) return [];
      opts.signal?.throwIfAborted();
      const loaded = await loader.get();
      const clippedQuery = query.slice(0, MAX_QUERY_CHARS);
      // If one pair fails or the caller aborts, the pairs still waiting are dropped at once.
      const failFast = new AbortController();
      const signal = opts.signal ? AbortSignal.any([opts.signal, failFast.signal]) : failFast.signal;
      try {
        // All pairs are queued together, so one request finishes before the next one starts.
        return await Promise.all(
          passages.map((passage) =>
            runInference('interactive', () => scoreOne(loaded, clippedQuery, passage), signal),
          ),
        );
      } catch (err) {
        failFast.abort(err);
        throw err;
      }
    },

    async warmup() {
      const loaded = await loader.get();
      if (warmed) return;
      await runInference('bulk', () => scoreOne(loaded, 'warm-up', 'warm-up'));
      warmed = true;
    },

    isReady: () => loader.isLoaded(),
  };
}

let singleton: Reranker | null = null;

/** The configured reranker, or `null` when RERANK_ENABLED is false. */
export function getReranker(): Reranker | null {
  if (!config.RERANK_ENABLED) return null;
  singleton ??= createLocalReranker(config.RERANKER_MODEL);
  return singleton;
}
