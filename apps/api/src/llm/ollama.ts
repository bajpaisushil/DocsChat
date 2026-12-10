import { ProviderLlmError, isAbortLike, isTimeoutLike, type LlmErrorCode } from './errors.js';
import { modelLabel } from './labels.js';
import {
  LlmError,
  type LlmErrorKind,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
  type LlmStreamSummary,
  type LlmTextEvent,
} from './types.js';

export interface OllamaProviderOptions {
  baseUrl: string;
  /** The active local model (an app setting, so it can change while the server runs). */
  getModel: () => Promise<string>;
  /** Model name to report before `getModel` has resolved for the first time. */
  initialModel?: string;
  /** Optional override (tests). */
  fetch?: typeof globalThis.fetch;
}

const ID = 'ollama' as const;
const NUM_CTX = 8192;
const KEEP_ALIVE_DURATION = '30m';
const TAGS_TTL_MS = 10_000;
const TAGS_TIMEOUT_MS = 2_000;
const KEEP_ALIVE: LlmTextEvent = { type: 'text', text: '' };

type FetchFn = typeof globalThis.fetch;

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

/** Ollama treats a name without a tag as ":latest". */
function withTag(name: string): string {
  const trimmed = name.trim().toLowerCase();
  return trimmed.includes(':') ? trimmed : `${trimmed}:latest`;
}

export function isModelInstalled(installed: readonly string[], model: string): boolean {
  const wanted = withTag(model);
  return installed.some((name) => withTag(name) === wanted);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Splits a fetch body into NDJSON objects. Cancels the body when the consumer stops early. */
export async function* readNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const parsed = parseJsonLine(line);
          if (parsed) yield parsed;
        }
        newline = buffer.indexOf('\n');
      }
    }
    finished = true;
    const rest = (buffer + decoder.decode()).trim();
    if (rest) {
      const parsed = parseJsonLine(rest);
      if (parsed) yield parsed;
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/* ------------------------------------------------------------------------------------------------
 * Installed models (/api/tags), cached per server so availability checks stay cheap.
 * ---------------------------------------------------------------------------------------------- */

const tagsCache = new Map<string, { at: number; models: string[] | null }>();

/** Forget cached /api/tags results (after a pull, or when the active model changes). */
export function invalidateOllamaTags(baseUrl?: string): void {
  if (baseUrl === undefined) tagsCache.clear();
  else tagsCache.delete(normalizeBaseUrl(baseUrl));
}

/**
 * Names of the installed models, or null when the Ollama server cannot be reached.
 * `maxAgeMs: 0` forces a fresh request (the result still refreshes the cache).
 */
export async function fetchOllamaTags(
  baseUrl: string,
  options: { maxAgeMs?: number; timeoutMs?: number; fetch?: FetchFn } = {},
): Promise<string[] | null> {
  const base = normalizeBaseUrl(baseUrl);
  const maxAge = options.maxAgeMs ?? TAGS_TTL_MS;
  const cached = tagsCache.get(base);
  if (cached && maxAge > 0 && Date.now() - cached.at < maxAge) return cached.models;

  let models: string[] | null = null;
  try {
    const doFetch = options.fetch ?? globalThis.fetch;
    const res = await doFetch(`${base}/api/tags`, { signal: AbortSignal.timeout(options.timeoutMs ?? TAGS_TIMEOUT_MS) });
    if (res.ok) {
      const data: unknown = await res.json();
      const list = isRecord(data) && Array.isArray(data.models) ? (data.models as unknown[]) : [];
      models = [];
      for (const entry of list) {
        if (!isRecord(entry)) continue;
        const name = typeof entry.name === 'string' ? entry.name : typeof entry.model === 'string' ? entry.model : '';
        if (name) models.push(name);
      }
    }
  } catch {
    models = null;
  }
  tagsCache.set(base, { at: Date.now(), models });
  return models;
}

/* ------------------------------------------------------------------------------------------------
 * <think>…</think> removal for reasoning models, safe across chunk boundaries.
 * ---------------------------------------------------------------------------------------------- */

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';

/** Length of the longest suffix of `text` that is a proper prefix of `tag`. */
function partialTagSuffix(text: string, tag: string): number {
  const max = Math.min(text.length, tag.length - 1);
  for (let length = max; length > 0; length -= 1) {
    if (tag.startsWith(text.slice(text.length - length))) return length;
  }
  return 0;
}

export class ThinkFilter {
  private buffer = '';
  private inside = false;
  private emitted = false;

  /** Feed a chunk; returns the text that is safe to show. */
  push(chunk: string): string {
    this.buffer += chunk;
    let out = '';
    for (;;) {
      if (this.inside) {
        const close = this.buffer.toLowerCase().indexOf(CLOSE_TAG);
        if (close === -1) {
          const keep = partialTagSuffix(this.buffer.toLowerCase(), CLOSE_TAG);
          this.buffer = keep ? this.buffer.slice(this.buffer.length - keep) : '';
          break;
        }
        this.buffer = this.buffer.slice(close + CLOSE_TAG.length);
        this.inside = false;
        continue;
      }
      const open = this.buffer.toLowerCase().indexOf(OPEN_TAG);
      if (open === -1) {
        const keep = partialTagSuffix(this.buffer.toLowerCase(), OPEN_TAG);
        out += this.buffer.slice(0, this.buffer.length - keep);
        this.buffer = keep ? this.buffer.slice(this.buffer.length - keep) : '';
        break;
      }
      out += this.buffer.slice(0, open);
      this.buffer = this.buffer.slice(open + OPEN_TAG.length);
      this.inside = true;
    }
    return this.visible(out);
  }

  /** End of stream: text held back as a possible tag start is ordinary text after all. */
  flush(): string {
    const rest = this.inside ? '' : this.buffer;
    this.buffer = '';
    return this.visible(rest);
  }

  /** Drops the blank lines models leave between the thinking block and the answer. */
  private visible(text: string): string {
    if (this.emitted) return text;
    const trimmed = text.replace(/^\s+/, '');
    if (trimmed) this.emitted = true;
    return trimmed;
  }
}

export function stripThinking(text: string): string {
  const filter = new ThinkFilter();
  return filter.push(text) + filter.flush();
}

/* ------------------------------------------------------------------------------------------------
 * Provider
 * ---------------------------------------------------------------------------------------------- */

function fail(kind: LlmErrorKind, message: string, detail: { status?: number; code?: LlmErrorCode } = {}): LlmError {
  return new ProviderLlmError(message, kind, ID, detail);
}

function mapTransportError(err: unknown, signal?: AbortSignal | null): LlmError {
  if (err instanceof LlmError) return err;
  if (signal?.aborted || isAbortLike(err)) return fail('aborted', 'The request to the local model was cancelled.');
  if (isTimeoutLike(err)) return fail('timeout', 'The local model did not respond in time.');
  return fail('network', 'The local model server could not be reached.');
}

function httpFailure(status: number, model: string): LlmError {
  if (status === 404) {
    return fail('not_configured', `The local model ${model} is not installed.`, { status, code: 'model_not_found' });
  }
  if (status === 400) return fail('bad_request', 'The local model server rejected the request.', { status });
  return fail('server', 'The local model server had an error.', { status });
}

function chatBody(model: string, req: LlmRequest, stream: boolean): string {
  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
  if (req.system.trim()) messages.push({ role: 'system', content: req.system });
  for (const m of req.messages) {
    if (m.content.trim()) messages.push({ role: m.role, content: m.content });
  }
  return JSON.stringify({
    model,
    messages,
    stream,
    keep_alive: KEEP_ALIVE_DURATION,
    options: { num_ctx: NUM_CTX, num_predict: Math.max(1, Math.floor(req.maxTokens)) },
    ...(req.jsonSchema ? { format: req.jsonSchema.schema } : {}),
  });
}

function messageContent(chunk: Record<string, unknown>): string {
  const message = chunk.message;
  return isRecord(message) && typeof message.content === 'string' ? message.content : '';
}

export function createOllamaProvider(opts: OllamaProviderOptions): LlmProvider {
  const base = normalizeBaseUrl(opts.baseUrl);
  const doFetch: FetchFn = (input, init) => (opts.fetch ?? globalThis.fetch)(input, init);
  let current = (opts.initialModel ?? '').trim();

  async function resolveModel(): Promise<string> {
    try {
      const model = (await opts.getModel()).trim();
      if (model) current = model;
    } catch {
      // Keep the last known model: a settings lookup must never break answering.
    }
    return current;
  }

  async function post(model: string, req: LlmRequest, streaming: boolean): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: chatBody(model, req, streaming),
        signal: req.signal ?? null,
      });
    } catch (err) {
      throw mapTransportError(err, req.signal);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw httpFailure(res.status, model);
    }
    return res;
  }

  async function* stream(req: LlmRequest): AsyncGenerator<LlmTextEvent, LlmStreamSummary> {
    const model = await resolveModel();
    if (!model) throw fail('not_configured', 'No local model is selected.');
    const res = await post(model, req, true);
    if (!res.body) throw fail('network', 'The local model server sent an empty response.');

    const filter = new ThinkFilter();
    let served = model;
    let stopReason: string | null = null;
    let finished = false;
    try {
      for await (const chunk of readNdjson(res.body)) {
        if (typeof chunk.error === 'string') throw fail('server', 'The local model reported an error while answering.');
        const visible = filter.push(messageContent(chunk));
        // Thinking text and empty chunks still prove the model is working.
        yield visible ? { type: 'text', text: visible } : KEEP_ALIVE;
        if (chunk.done === true) {
          finished = true;
          if (typeof chunk.model === 'string' && chunk.model) served = chunk.model;
          stopReason = typeof chunk.done_reason === 'string' ? chunk.done_reason : null;
          break;
        }
      }
    } catch (err) {
      throw mapTransportError(err, req.signal);
    }
    if (!finished) {
      if (req.signal?.aborted) throw fail('aborted', 'The request to the local model was cancelled.');
      throw fail('network', 'The local model stopped before finishing its answer.');
    }
    const tail = filter.flush();
    if (tail) yield { type: 'text', text: tail };
    return { model: served, stopReason };
  }

  async function generate(req: LlmRequest): Promise<LlmResult> {
    const model = await resolveModel();
    if (!model) throw fail('not_configured', 'No local model is selected.');
    const res = await post(model, req, false);
    let data: unknown;
    try {
      data = await res.json();
    } catch (err) {
      if (req.signal?.aborted || isAbortLike(err)) throw mapTransportError(err, req.signal);
      throw fail('server', 'The local model server sent an unreadable response.');
    }
    if (!isRecord(data) || typeof data.error === 'string') {
      throw fail('server', 'The local model reported an error while answering.');
    }
    const served = typeof data.model === 'string' && data.model ? data.model : model;
    return {
      providerId: ID,
      label: modelLabel(ID, model),
      model: served,
      text: stripThinking(messageContent(data)),
      stopReason: typeof data.done_reason === 'string' ? data.done_reason : null,
    };
  }

  return {
    id: ID,
    get label() {
      return modelLabel(ID, current || 'local model');
    },
    get model() {
      return current;
    },
    isLocal: true,
    prefersCompactPrompt: true,
    async isAvailable() {
      const model = await resolveModel();
      const installed = await fetchOllamaTags(base, { fetch: doFetch });
      if (installed === null) {
        return { ok: false, detail: 'The local model server is not running or cannot be reached.', state: 'unavailable' };
      }
      if (!model || !isModelInstalled(installed, model)) {
        return {
          ok: false,
          detail: model ? `${model} is not installed yet. Install it in Settings.` : 'No local model is selected.',
          state: 'not_configured',
        };
      }
      return { ok: true, detail: null };
    },
    stream,
    generate,
  };
}
