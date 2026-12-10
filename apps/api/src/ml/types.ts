/* ================================================================================================
 * Retrieval-model contracts (embeddings + cross-encoder reranker)
 *
 * Default: both run locally in-process via @huggingface/transformers (ONNX), so document text is
 * never sent to a third party just to be indexed, and search keeps working with no API keys and
 * no internet. Models are downloaded once into MODEL_CACHE_DIR (baked into the Docker image).
 * ============================================================================================== */

export const EMBEDDING_DIMENSIONS = 384;

export interface Embedder {
  /** Stable id stored with each version (e.g. "Xenova/bge-small-en-v1.5"); vectors from different ids never mix. */
  readonly id: string;
  readonly dimensions: number;
  /** L2-normalised vectors, one per input, same order. Batches internally. */
  embedDocuments(
    texts: string[],
    opts?: { batchSize?: number; onProgress?: (done: number, total: number) => void; signal?: AbortSignal },
  ): Promise<Float32Array[]>;
  /** L2-normalised query vector (adds the model's query instruction prefix if it has one). */
  embedQuery(text: string): Promise<Float32Array>;
  /** Loads the model if needed. Safe to call repeatedly / concurrently. */
  warmup(): Promise<void>;
  isReady(): boolean;
}

export interface Reranker {
  readonly id: string;
  /**
   * Relevance of each passage to the query — raw cross-encoder logits (higher = more relevant;
   * roughly > 0 relevant, < -5 clearly irrelevant for ms-marco models). Same order as `passages`.
   */
  score(query: string, passages: string[], opts?: { signal?: AbortSignal }): Promise<number[]>;
  warmup(): Promise<void>;
  isReady(): boolean;
}

/** Postgres pgvector literal: '[0.1,0.2,...]' */
export function toPgVector(v: Float32Array | number[]): string {
  return `[${Array.from(v, (x) => (Number.isFinite(x) ? x : 0)).join(',')}]`;
}

export function cosineSimilarity(a: Float32Array | number[], b: Float32Array | number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Logistic squash of a cross-encoder logit into (0,1) for display/thresholds. */
export function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}
