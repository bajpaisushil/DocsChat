import type { PreTrainedModel, PreTrainedTokenizer } from '@huggingface/transformers';
import OpenAI, { type ClientOptions } from 'openai';
import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  createLazyLoader,
  encodeSequence,
  loadTransformers,
  modelLoadOptions,
  pickFloatTensor,
  runInference,
  type TransformersModule,
} from './runtime.js';
import { EMBEDDING_DIMENSIONS, type Embedder } from './types.js';

/* ================================================================================================
 * Embedders
 *
 * Local (default): a small BERT-style sentence encoder run in-process through ONNX, so document
 * text never leaves the server to be indexed. One sequence per model call (see runtime.ts).
 * OpenAI (opt-in via EMBEDDINGS_PROVIDER=openai): text-embedding-3-small cut to 384 dimensions.
 * ============================================================================================== */

const DEFAULT_PROGRESS_EVERY = 16;

/** BGE English v1.5 retrieval instruction, added to queries only (passages are embedded as they are). */
export const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

type Pooling = 'cls' | 'mean';

interface EmbeddingProfile {
  pooling: Pooling;
  queryPrefix: string;
}

/**
 * How a model turns token states into a sentence vector. BGE models use the [CLS] token and a query
 * instruction. Any other model gets mean pooling and no prefix (the sentence-transformers default);
 * only the default BGE model is covered by tests.
 */
export function embeddingProfile(modelId: string): EmbeddingProfile {
  if (/(^|\/)bge-/i.test(modelId)) return { pooling: 'cls', queryPrefix: BGE_QUERY_PREFIX };
  return { pooling: 'mean', queryPrefix: '' };
}

/** Sentence vector from token states laid out as [tokens x width]; not yet normalised. */
export function poolTokens(states: Float32Array, tokens: number, width: number, pooling: Pooling): Float32Array {
  const out = new Float32Array(width);
  if (tokens <= 0 || states.length < tokens * width) return out;
  if (pooling === 'cls') {
    out.set(states.subarray(0, width));
    return out;
  }
  for (let t = 0; t < tokens; t++) {
    const row = t * width;
    for (let i = 0; i < width; i++) out[i] = (out[i] as number) + (states[row + i] as number);
  }
  for (let i = 0; i < width; i++) out[i] = (out[i] as number) / tokens;
  return out;
}

/** Scales `v` to unit length in place. Throws when the vector is unusable (zero or non-finite). */
export function l2Normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) throw new Error('The embedding model returned an unusable vector.');
  for (let i = 0; i < v.length; i++) v[i] = (v[i] as number) / norm;
  return v;
}

/** `batchSize` as an integer in [1, max]; `fallback` when it is missing or not a number. */
function clampBatchSize(batchSize: number | undefined, fallback: number, max: number): number {
  if (batchSize === undefined || !Number.isFinite(batchSize)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(batchSize)));
}

/* ------------------------------------------------------------------------------------------------
 * Local embedder
 * ---------------------------------------------------------------------------------------------- */

interface LoadedEmbedder {
  lib: TransformersModule;
  tokenizer: PreTrainedTokenizer;
  model: PreTrainedModel;
}

export function createLocalEmbedder(modelId: string): Embedder {
  const profile = embeddingProfile(modelId);
  let warmed = false;

  const loader = createLazyLoader<LoadedEmbedder>(async () => {
    const lib = await loadTransformers();
    const tokenizer = await lib.AutoTokenizer.from_pretrained(modelId);
    const model = await lib.AutoModel.from_pretrained(modelId, modelLoadOptions());
    return { lib, tokenizer, model };
  });

  async function embedOne(loaded: LoadedEmbedder, text: string): Promise<Float32Array> {
    const feeds = encodeSequence(loaded.lib, loaded.tokenizer, text);
    const output: unknown = await loaded.model._call(feeds);
    const states = pickFloatTensor(loaded.lib, output, ['last_hidden_state', 'token_embeddings']);
    const [batch, tokens, width] = states?.dims ?? [];
    if (!states || states.dims.length !== 3 || batch !== 1 || tokens === undefined) {
      throw new Error(`Embedding model ${modelId} did not return token states.`);
    }
    if (width !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding model ${modelId} produces ${width}-dimensional vectors; this database stores ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    return l2Normalize(poolTokens(states.data, tokens, width, profile.pooling));
  }

  return {
    id: modelId,
    dimensions: EMBEDDING_DIMENSIONS,

    async embedDocuments(texts, opts = {}) {
      const total = texts.length;
      if (total === 0) return [];
      const { signal, onProgress } = opts;
      // Texts are embedded one by one whatever `batchSize` is; it only sets how often progress is reported.
      const every = clampBatchSize(opts.batchSize, DEFAULT_PROGRESS_EVERY, 256);
      signal?.throwIfAborted();
      const loaded = await loader.get();
      const vectors: Float32Array[] = [];
      for (let i = 0; i < total; i++) {
        const text = texts[i] ?? '';
        // Each text waits for its own turn, so a user's query never sits behind a whole document.
        vectors.push(await runInference('bulk', () => embedOne(loaded, text), signal));
        if ((i + 1) % every === 0 || i + 1 === total) onProgress?.(i + 1, total);
      }
      return vectors;
    },

    async embedQuery(text) {
      const loaded = await loader.get();
      return runInference('interactive', () => embedOne(loaded, profile.queryPrefix + text));
    },

    async warmup() {
      const loaded = await loader.get();
      if (warmed) return;
      // One real inference: allocates the session's buffers and proves the model is 384-dimensional.
      await runInference('bulk', () => embedOne(loaded, 'warm-up'));
      warmed = true;
    },

    isReady: () => loader.isLoaded(),
  };
}

/* ------------------------------------------------------------------------------------------------
 * OpenAI embedder (opt-in: sends chunk text and queries to OpenAI)
 * ---------------------------------------------------------------------------------------------- */

const OPENAI_BATCH_SIZE = 64;
/** About 2k tokens: far beyond what the local model reads (512 tokens), well inside the API's 8k limit. */
const OPENAI_MAX_INPUT_CHARS = 8_000;

export interface OpenAIEmbedderOptions {
  apiKey: string;
  model: string;
  baseURL?: string;
  /** Test seam: replaces the HTTP transport. */
  fetch?: ClientOptions['fetch'];
}

export function createOpenAIEmbedder(opts: OpenAIEmbedderOptions): Embedder {
  const model = opts.model.trim();
  let client: OpenAI | null = null;
  const getClient = (): OpenAI => {
    client ??= new OpenAI({
      apiKey: opts.apiKey,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      // The SDK retries connection errors, 408, 409, 429 and 5xx with backoff.
      maxRetries: 3,
      timeout: 60_000,
      // Never let SDK debug logging (OPENAI_LOG) print document text.
      logLevel: 'off',
    });
    return client;
  };

  async function embedBatch(texts: string[], signal: AbortSignal | undefined): Promise<Float32Array[]> {
    const response = await getClient()
      .embeddings.create(
        {
          model,
          // The API rejects empty strings, so an empty text is sent as a single dot.
          input: texts.map((t) => (t.trim() === '' ? '.' : t.slice(0, OPENAI_MAX_INPUT_CHARS))),
          dimensions: EMBEDDING_DIMENSIONS,
          encoding_format: 'float',
        },
        signal ? { signal } : undefined,
      )
      .catch((err: unknown) => {
        // Same contract as the local embedder: an aborted call rejects with the signal's reason.
        signal?.throwIfAborted();
        throw err;
      });
    const vectors = new Array<Float32Array | undefined>(texts.length);
    for (const item of response.data) {
      if (item.embedding.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
          `OpenAI embedding model ${model} returned ${item.embedding.length}-dimensional vectors; this database stores ${EMBEDDING_DIMENSIONS}.`,
        );
      }
      if (item.index >= 0 && item.index < texts.length) vectors[item.index] = l2Normalize(Float32Array.from(item.embedding));
    }
    return vectors.map((v) => {
      if (!v) throw new Error('The embeddings API returned fewer vectors than texts.');
      return v;
    });
  }

  return {
    id: `openai/${model}`,
    dimensions: EMBEDDING_DIMENSIONS,

    async embedDocuments(texts, o = {}) {
      const total = texts.length;
      if (total === 0) return [];
      const size = clampBatchSize(o.batchSize, OPENAI_BATCH_SIZE, OPENAI_BATCH_SIZE);
      const vectors: Float32Array[] = [];
      for (let start = 0; start < total; start += size) {
        o.signal?.throwIfAborted();
        vectors.push(...(await embedBatch(texts.slice(start, start + size), o.signal)));
        o.onProgress?.(vectors.length, total);
      }
      return vectors;
    },

    async embedQuery(text) {
      const [vector] = await embedBatch([text], undefined);
      if (!vector) throw new Error('The embeddings API returned no vector.');
      return vector;
    },

    // Nothing to load, and a paid request at boot would be wasteful.
    warmup: () => Promise.resolve(),
    isReady: () => true,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Process-wide embedder chosen by configuration
 * ---------------------------------------------------------------------------------------------- */

let singleton: Embedder | null = null;

export function getEmbedder(): Embedder {
  if (singleton) return singleton;
  if (config.EMBEDDINGS_PROVIDER === 'openai') {
    if (config.OPENAI_API_KEY) {
      singleton = createOpenAIEmbedder({
        apiKey: config.OPENAI_API_KEY,
        model: config.OPENAI_EMBEDDING_MODEL,
        ...(config.OPENAI_BASE_URL ? { baseURL: config.OPENAI_BASE_URL } : {}),
      });
      return singleton;
    }
    logger.warn(
      { model: config.EMBEDDING_MODEL },
      'ml: EMBEDDINGS_PROVIDER=openai but OPENAI_API_KEY is not set; using the local embedding model',
    );
  }
  singleton = createLocalEmbedder(config.EMBEDDING_MODEL);
  return singleton;
}
