import { availableParallelism } from 'node:os';
import type * as Transformers from '@huggingface/transformers';
import { config } from '../config.js';
import { logger } from '../logger.js';

/* ================================================================================================
 * Shared runtime for the local retrieval models (embedder + cross-encoder reranker).
 *
 * Three facts about the stack shape everything in this file (each was checked against the
 * installed packages, not assumed):
 *
 * 1. onnxruntime-node runs `session.run()` SYNCHRONOUSLY on the Node main thread (it is only
 *    wrapped in `setImmediate`). A batch of 16 passages would therefore freeze HTTP, SSE and job
 *    heartbeats for seconds. We run ONE sequence per call, so the event loop gets a turn between
 *    sequences and a single block is one passage long.
 * 2. The quantized (q8) weights use dynamic quantization: activation ranges are computed over the
 *    whole input tensor, so in a padded batch a text's vector depends on its batch neighbours.
 *    One sequence per call makes every vector and every rerank score reproducible.
 * 3. Inference is CPU-bound and serial anyway, so a single small queue orders it: interactive work
 *    (a user's query embedding, reranking) goes ahead of bulk document embedding.
 * ============================================================================================== */

export type TransformersModule = typeof Transformers;

/**
 * Which ONNX weights to load: `q8` = `onnx/model_quantized.onnx` (the library's Node default is
 * `fp32` = `onnx/model.onnx`). Measured on the 2-vCPU dev box: about 1.5x less CPU time per passage,
 * half the resident memory and a quarter of the download, for vectors with cosine ≈ 0.997 to fp32.
 */
export const MODEL_DTYPE = 'q8' as const;

/** Both default models are BERT-style encoders with a 512-token window. */
export const MAX_SEQUENCE_TOKENS = 512;

/** Guard so a pathological input (a giant table row) cannot stall the tokenizer; far above 512 tokens. */
export const MAX_INPUT_CHARS = 16_000;

/**
 * Intra-op threads for one ONNX session. Logical CPUs usually come in SMT pairs, so half of them is
 * the number of physical cores (ONNX Runtime's own default, except that it ignores container CPU
 * limits). On a 2-vCPU machine that is 1: a second thread on the sibling hyper-thread cost 60–80%
 * more CPU time for no reliable gain, and the API and worker processes share those two CPUs.
 */
export function intraOpThreadsFor(logicalCpus: number): number {
  if (!Number.isFinite(logicalCpus)) return 1;
  return Math.max(1, Math.min(4, Math.floor(logicalCpus / 2)));
}

export const INTRA_OP_THREADS = intraOpThreadsFor(availableParallelism());

/** Options for `AutoModel*.from_pretrained` shared by both models. */
export function modelLoadOptions(): Transformers.PretrainedModelOptions {
  return {
    dtype: MODEL_DTYPE,
    session_options: {
      intraOpNumThreads: INTRA_OP_THREADS,
      interOpNumThreads: 1,
      executionMode: 'sequential',
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Library loading and configuration (once per process, on first use)
 * ---------------------------------------------------------------------------------------------- */

let library: Promise<TransformersModule> | null = null;

function configure(lib: TransformersModule): void {
  const { env, LogLevel } = lib;
  // Downloads are cached in MODEL_CACHE_DIR/<model id>/…; the same folder is where hand-placed
  // local models are looked up, so the library never probes inside node_modules.
  env.cacheDir = config.MODEL_CACHE_DIR;
  env.localModelPath = config.MODEL_CACHE_DIR;
  env.allowLocalModels = true;
  env.useFSCache = true;
  // false = models must already be in the cache (baked into the image); a missing file is an error.
  env.allowRemoteModels = config.ALLOW_REMOTE_MODELS;
  // Privacy: at ERROR level the library prints "Inputs given to model" (token ids, i.e. document
  // text) when an inference fails. We log ids, counts and timings ourselves instead.
  env.logLevel = LogLevel.NONE;
}

/**
 * The configured @huggingface/transformers module. Imported lazily so that merely importing this
 * package (tests, serverless cold starts, the composition root) does not load native bindings.
 */
export function loadTransformers(): Promise<TransformersModule> {
  library ??= import('@huggingface/transformers').then((lib) => {
    configure(lib);
    return lib;
  });
  return library;
}

/** Used by the prefetch CLI, whose whole purpose is to download, whatever ALLOW_REMOTE_MODELS says. */
export async function allowRemoteModelDownloads(): Promise<void> {
  const lib = await loadTransformers();
  lib.env.allowRemoteModels = true;
}

/* ------------------------------------------------------------------------------------------------
 * Lazy, retry-aware loading of one model
 * ---------------------------------------------------------------------------------------------- */

export interface LazyLoader<T> {
  /** Resolves with the loaded value; concurrent callers share one load. */
  get(): Promise<T>;
  isLoaded(): boolean;
}

/**
 * Memoises a successful load forever. After a failure, callers fail fast with the same error for
 * `cooldownMs` (so an offline server does not retry a download on every search), then the next
 * caller tries again.
 */
export function createLazyLoader<T>(
  load: () => Promise<T>,
  opts: { cooldownMs?: number; now?: () => number } = {},
): LazyLoader<T> {
  const cooldownMs = opts.cooldownMs ?? 60_000;
  const now = opts.now ?? Date.now;
  let pending: Promise<T> | null = null;
  let loaded = false;
  let failure: { at: number; error: unknown } | null = null;

  return {
    get() {
      if (pending) return pending;
      if (failure && now() - failure.at < cooldownMs) return Promise.reject(toError(failure.error));
      failure = null;
      const attempt = Promise.resolve()
        .then(load)
        .then(
          (value) => {
            loaded = true;
            return value;
          },
          (error: unknown) => {
            failure = { at: now(), error };
            pending = null;
            throw toError(error);
          },
        );
      pending = attempt;
      return attempt;
    },
    isLoaded: () => loaded,
  };
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(typeof value === 'string' ? value : 'Model loading failed');
}

/** Message of an error for logs. Model-loading errors mention ids and paths, never document text. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}

/* ------------------------------------------------------------------------------------------------
 * Inference queue: one sequence at a time, interactive before bulk
 * ---------------------------------------------------------------------------------------------- */

export type InferencePriority = 'interactive' | 'bulk';

interface QueueEntry {
  start: () => void;
}

export class InferenceQueue {
  private readonly lanes: Record<InferencePriority, QueueEntry[]> = { interactive: [], bulk: [] };
  private running = false;
  private interactiveStreak = 0;

  /**
   * @param maxInteractiveStreak after this many interactive tasks have overtaken waiting bulk work,
   *   one bulk task is let through, so ingestion still advances under constant chat load.
   */
  constructor(private readonly maxInteractiveStreak = 32) {}

  /** Tasks waiting to start (excludes the running one). */
  get waiting(): number {
    return this.lanes.interactive.length + this.lanes.bulk.length;
  }

  get busy(): boolean {
    return this.running;
  }

  /**
   * Runs `task` when it reaches the front of its lane. If `signal` aborts while the task is still
   * waiting, it is dropped and the promise rejects with the signal's reason. A task that has
   * started always runs to completion (ONNX inference cannot be interrupted).
   */
  async run<T>(priority: InferencePriority, task: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const granted = await this.waitForTurn(priority, signal);
    if (!granted) {
      signal?.throwIfAborted();
      throw new DOMException('This operation was aborted', 'AbortError');
    }
    try {
      return await task();
    } finally {
      this.running = false;
      this.pump();
    }
  }

  /** Resolves `true` when it is this caller's turn, `false` if it was aborted while waiting. */
  private waitForTurn(priority: InferencePriority, signal: AbortSignal | undefined): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const lane = this.lanes[priority];
      let detach = (): void => {};
      const entry: QueueEntry = {
        start: () => {
          detach();
          resolve(true);
        },
      };
      if (signal) {
        const onAbort = (): void => {
          const at = lane.indexOf(entry);
          if (at === -1) return; // already started
          lane.splice(at, 1);
          resolve(false);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        detach = () => signal.removeEventListener('abort', onAbort);
      }
      lane.push(entry);
      this.pump();
    });
  }

  private pump(): void {
    if (this.running) return;
    const next = this.take();
    if (!next) return;
    this.running = true;
    next.start();
  }

  private take(): QueueEntry | undefined {
    const { interactive, bulk } = this.lanes;
    if (bulk.length > 0 && (interactive.length === 0 || this.interactiveStreak >= this.maxInteractiveStreak)) {
      this.interactiveStreak = 0;
      return bulk.shift();
    }
    if (interactive.length > 0) {
      this.interactiveStreak = bulk.length > 0 ? this.interactiveStreak + 1 : 0;
      return interactive.shift();
    }
    return undefined;
  }
}

/** The process-wide queue every local model call goes through. */
export const inferenceQueue = new InferenceQueue();

export function runInference<T>(
  priority: InferencePriority,
  task: () => Promise<T> | T,
  signal?: AbortSignal,
): Promise<T> {
  return inferenceQueue.run(priority, task, signal);
}

/* ------------------------------------------------------------------------------------------------
 * Tokenisation of one sequence (or one query/passage pair)
 * ---------------------------------------------------------------------------------------------- */

/**
 * transformers.js truncates by cutting the id array, which also cuts the final [SEP] that the
 * reference (Python) tokenizer keeps and the models were trained with (measured effect on a
 * truncated passage: 0.3–0.6 rerank logits). A full-length row that does not end in [SEP] was
 * truncated, so put the separator back in the last position. Mutates and returns `ids`.
 */
export function restoreTrailingSeparator(ids: number[], maxTokens: number, sepTokenId: unknown): number[] {
  if (typeof sepTokenId !== 'number' || !Number.isInteger(sepTokenId)) return ids;
  if (ids.length > 0 && ids.length >= maxTokens && ids[ids.length - 1] !== sepTokenId) {
    ids[ids.length - 1] = sepTokenId;
  }
  return ids;
}

export type ModelFeeds = Record<string, Transformers.Tensor>;

/**
 * Model inputs of shape [1, tokens] for one text, or for one (text, pair) cross-encoder input,
 * truncated to the model's window (at most 512 tokens).
 */
export function encodeSequence(
  lib: TransformersModule,
  tokenizer: Transformers.PreTrainedTokenizer,
  text: string,
  pair?: string,
): ModelFeeds {
  const modelLimit: unknown = tokenizer.model_max_length;
  const maxTokens =
    typeof modelLimit === 'number' && modelLimit > 0
      ? Math.min(MAX_SEQUENCE_TOKENS, Math.floor(modelLimit))
      : MAX_SEQUENCE_TOKENS;
  const encoded = tokenizer._call<string, false>(text.slice(0, MAX_INPUT_CHARS), {
    ...(pair === undefined ? {} : { text_pair: pair.slice(0, MAX_INPUT_CHARS) }),
    truncation: true,
    max_length: maxTokens,
    return_tensor: false,
  });
  const ids = restoreTrailingSeparator(encoded.input_ids, maxTokens, tokenizer.sep_token_id);
  const dims = [1, ids.length];
  const int64 = (values: number[]): Transformers.Tensor =>
    new lib.Tensor(
      'int64',
      BigInt64Array.from(values, (v) => BigInt(v)),
      dims,
    );
  const feeds: ModelFeeds = { input_ids: int64(ids), attention_mask: int64(encoded.attention_mask) };
  if (encoded.token_type_ids) feeds.token_type_ids = int64(encoded.token_type_ids);
  return feeds;
}

/** The first of `names` that the model output holds as a float32 tensor. */
export function pickFloatTensor(
  lib: TransformersModule,
  output: unknown,
  names: readonly string[],
): { data: Float32Array; dims: number[] } | null {
  if (typeof output !== 'object' || output === null) return null;
  for (const name of names) {
    const value: unknown = (output as Record<string, unknown>)[name];
    if (!(value instanceof lib.Tensor)) continue;
    const data: unknown = value.data;
    if (data instanceof Float32Array) return { data, dims: value.dims };
  }
  return null;
}

/* ------------------------------------------------------------------------------------------------
 * Warm-up
 * ---------------------------------------------------------------------------------------------- */

/**
 * Loads both retrieval models so the first search does not pay for it. Never throws: a model that
 * cannot be loaded is reported as `false` and search degrades (keyword-only / no reranking).
 * `reranker` is also `false` when reranking is switched off.
 */
export async function warmupModels(): Promise<{ embedder: boolean; reranker: boolean }> {
  const result = { embedder: false, reranker: false };
  try {
    // Imported here because both modules import this file.
    const [{ getEmbedder }, { getReranker }] = await Promise.all([import('./embedder.js'), import('./reranker.js')]);
    result.embedder = await warm('embedder', getEmbedder());
    const reranker = getReranker();
    if (reranker) result.reranker = await warm('reranker', reranker);
  } catch (err) {
    logger.warn({ err: errorMessage(err) }, 'ml: warm-up failed');
  }
  return result;
}

async function warm(kind: 'embedder' | 'reranker', model: { id: string; warmup(): Promise<void> }): Promise<boolean> {
  const started = Date.now();
  try {
    await model.warmup();
    logger.info({ kind, model: model.id, ms: Date.now() - started }, 'ml: model ready');
    return true;
  } catch (err) {
    logger.warn({ kind, model: model.id, err: errorMessage(err) }, 'ml: model could not be loaded');
    return false;
  }
}
