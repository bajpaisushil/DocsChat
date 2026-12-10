import type { ProviderStatusDTO } from '@docschat/shared';
import {
  AllProvidersFailedError,
  LlmError,
  type ChainOptions,
  type ChainStreamEvent,
  type LlmChain,
  type LlmProviderId,
  type LlmRequest,
  type LlmResult,
} from '../../../src/llm/types.js';
import { EMBEDDING_DIMENSIONS, type Embedder, type Reranker } from '../../../src/ml/types.js';
import type { AnswerEvent, RetrievedChunk, SourcePassage } from '../../../src/rag/types.js';

/* Deterministic stand-ins for the LLM chain, the embedder and the cross-encoder. */

const FAKE_STOPWORDS = new Set(
  'a an the of to in on for and or is are was were be by with what which who how does do did it its this that these those as at from about your my our me i there any'.split(
    ' ',
  ),
);

/** Lower-cased words, stop words removed, trailing plural "s" dropped. */
export function fakeTokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((w) => !FAKE_STOPWORDS.has(w))
    .map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w));
}

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Bag-of-words hashed into 384 dimensions, L2-normalised: shared words ⇒ higher cosine. */
export class FakeEmbedder implements Embedder {
  readonly id = 'fake/hash-embedder';
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly queries: string[] = [];

  constructor(private readonly options: { fail?: boolean } = {}) {}

  embed(text: string): Float32Array {
    const v = new Float32Array(this.dimensions);
    for (const word of fakeTokens(text)) {
      const i = fnv1a(word) % this.dimensions;
      v[i] = (v[i] ?? 0) + 1;
    }
    let norm = 0;
    for (const x of v) norm += x * x;
    if (norm === 0) {
      v[0] = 1;
      return v;
    }
    const length = Math.sqrt(norm);
    for (let i = 0; i < v.length; i++) v[i] = (v[i] ?? 0) / length;
    return v;
  }

  embedDocuments(texts: string[]): Promise<Float32Array[]> {
    return Promise.resolve(texts.map((t) => this.embed(t)));
  }

  embedQuery(text: string): Promise<Float32Array> {
    this.queries.push(text);
    if (this.options.fail) return Promise.reject(new Error('embedder unavailable'));
    return Promise.resolve(this.embed(text));
  }

  warmup(): Promise<void> {
    return Promise.resolve();
  }

  isReady(): boolean {
    return true;
  }
}

/** Logit = −10 + 20 × (share of the query's words found in the passage). */
export class FakeReranker implements Reranker {
  readonly id = 'fake/overlap-reranker';
  readonly calls: Array<{ query: string; passages: string[] }> = [];

  constructor(private readonly options: { fail?: boolean } = {}) {}

  score(query: string, passages: string[]): Promise<number[]> {
    this.calls.push({ query, passages });
    if (this.options.fail) return Promise.reject(new Error('reranker unavailable'));
    const q = new Set(fakeTokens(query));
    return Promise.resolve(
      passages.map((p) => {
        if (q.size === 0) return -10;
        const words = new Set(fakeTokens(p));
        let hit = 0;
        for (const w of q) if (words.has(w)) hit++;
        return -10 + (20 * hit) / q.size;
      }),
    );
  }

  warmup(): Promise<void> {
    return Promise.resolve();
  }

  isReady(): boolean {
    return true;
  }
}

export type FakeStreamStep =
  | ChainStreamEvent
  | { type: 'throw'; error: Error }
  /** Block until the request's signal aborts (then throw like a real provider would). */
  | { type: 'hang' };

type GenerateFn = (req: LlmRequest, opts: ChainOptions) => Promise<LlmResult & { fallbackReason: string | null }>;

/** Replays a scripted stream; records every request. */
export class FakeChain implements LlmChain {
  readonly streamCalls: Array<{ req: LlmRequest; opts: ChainOptions }> = [];
  readonly generateCalls: Array<{ req: LlmRequest; opts: ChainOptions }> = [];

  constructor(private readonly script: { stream?: FakeStreamStep[]; generate?: GenerateFn } = {}) {}

  async *stream(req: LlmRequest, opts: ChainOptions): AsyncGenerator<ChainStreamEvent> {
    this.streamCalls.push({ req, opts });
    for (const step of this.script.stream ?? []) {
      await Promise.resolve();
      if (opts.signal?.aborted) throw new LlmError('aborted', 'aborted', 'anthropic');
      if (step.type === 'throw') throw step.error;
      if (step.type === 'hang') {
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) resolve();
          opts.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new LlmError('aborted', 'aborted', 'anthropic');
      }
      yield step;
    }
  }

  generate(req: LlmRequest, opts: ChainOptions): Promise<LlmResult & { fallbackReason: string | null }> {
    this.generateCalls.push({ req, opts });
    if (this.script.generate) return this.script.generate(req, opts);
    return Promise.reject(new AllProvidersFailedError([]));
  }

  status(): Promise<ProviderStatusDTO[]> {
    return Promise.resolve([]);
  }

  testCredential(): Promise<{ ok: boolean; message: string; model: string }> {
    return Promise.resolve({ ok: true, message: 'ok', model: 'fake' });
  }
}

/** provider → text deltas → done, as the real chain emits for a successful answer. */
export function answerSteps(
  text: string,
  options: { providerId?: LlmProviderId; label?: string; model?: string; chunkSize?: number; fallbackReason?: string } = {},
): FakeStreamStep[] {
  const providerId = options.providerId ?? 'anthropic';
  const label = options.label ?? 'Claude Opus 5.5';
  const model = options.model ?? 'claude-opus-5-5';
  const size = options.chunkSize ?? 7;
  const steps: FakeStreamStep[] = [{ type: 'provider', providerId, label, model }];
  for (let i = 0; i < text.length; i += size) steps.push({ type: 'text', text: text.slice(i, i + size) });
  steps.push({
    type: 'done',
    providerId,
    label,
    model,
    text,
    stopReason: 'end_turn',
    fallbackReason: options.fallbackReason ?? null,
  });
  return steps;
}

export function generateResult(text: string): LlmResult & { fallbackReason: string | null } {
  return {
    providerId: 'anthropic',
    label: 'Claude Opus 5.5',
    model: 'claude-opus-5-5',
    text,
    stopReason: 'end_turn',
    fallbackReason: null,
  };
}

let chunkCounter = 0;

/** A retrieved chunk with sensible defaults. */
export function chunk(content: string, overrides: Partial<RetrievedChunk> = {}): RetrievedChunk {
  chunkCounter++;
  const n = String(chunkCounter).padStart(12, '0');
  return {
    chunkId: `00000000-0000-4000-8000-${n}`,
    documentId: '10000000-0000-4000-8000-000000000001',
    versionId: '20000000-0000-4000-8000-000000000001',
    documentTitle: 'Lease Agreement',
    versionNumber: 1,
    kind: 'text',
    sectionPath: '',
    pageStart: 1,
    pageEnd: 1,
    content,
    flags: {},
    scores: { vector: 0.8, keyword: null, rrf: 0.03, rerank: 5 },
    ...overrides,
  };
}

/** Numbered sources [1..n] from contents. */
export function sources(...contents: Array<string | RetrievedChunk>): SourcePassage[] {
  return contents.map((c, i) => ({ ...(typeof c === 'string' ? chunk(c) : c), marker: i + 1 }));
}

export async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

export function eventTypes(events: AnswerEvent[]): string[] {
  return events.map((e) => (e.type === 'status' ? `status:${e.stage}` : e.type));
}
