import OpenAI, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
} from 'openai';
import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  ProviderLlmError,
  isAbortLike,
  isTimeoutLike,
  kindFromStatus,
  retryAfterFromError,
  type LlmErrorCode,
} from './errors.js';
import { safeSchemaName, toStrictJsonSchema } from './json-schema.js';
import { modelLabel, servedModelLabel } from './labels.js';
import {
  LlmError,
  type LlmErrorKind,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
  type LlmStreamSummary,
  type LlmTextEvent,
} from './types.js';

type CompatibleId = 'openai' | 'xai' | 'groq';

export interface OpenAICompatibleProviderOptions {
  id: CompatibleId;
  apiKey: string;
  model: string;
  baseURL?: string;
  /**
   * For API tiers with a tight tokens-per-minute allowance (Groq's free tier): ask the chain for
   * the compact prompt and cap the output budget, which such tiers count against the allowance
   * up front.
   */
  tightLimits?: {
    maxOutputTokens: number;
    /**
     * Model for everything that is not an answer (overviews, rewrites, titles). Allowances are per
     * model, so background work on a second model leaves the answer model's allowance alone.
     */
    auxModel?: string;
  };
  /**
   * Other models on the same key, tried in order when the request's model is out of allowance for
   * longer than a short wait covers. Groq's free tier has a daily token budget per model: when one
   * model has used its day up, the next still has its own.
   */
  fallbackModels?: string[];
  /** Optional overrides (tests). */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

type ResponsesParams = OpenAI.Responses.ResponseCreateParamsNonStreaming;
type ResponsesResult = OpenAI.Responses.Response;

const NAMES: Record<CompatibleId, string> = { openai: 'OpenAI', xai: 'Grok', groq: 'Groq' };
const DEFAULT_BASE_URLS: Record<CompatibleId, string | undefined> = {
  openai: config.OPENAI_BASE_URL,
  xai: config.XAI_BASE_URL,
  groq: config.GROQ_BASE_URL,
};
/** Generous transport ceilings; the chain enforces the real first-token / idle / attempt timeouts. */
const STREAM_REQUEST_TIMEOUT_MS = 10 * 60_000;
const GENERATE_REQUEST_TIMEOUT_MS = 120_000;
const KEEP_ALIVE: LlmTextEvent = { type: 'text', text: '' };
/** A rate limit that takes longer than this to clear is a used-up allowance, not a burst. */
const LONG_RATE_LIMIT_MS = 60_000;
/** A model that hit such a limit is tried last for this long (or until the limit clears, if sooner). */
const MODEL_REST_MAX_MS = 5 * 60_000;

/** The provider said "not for a while" (or did not say when): waiting a few seconds will not help. */
function isLongRateLimit(error: LlmError): boolean {
  if (error.kind !== 'rate_limit' || !(error instanceof ProviderLlmError)) return false;
  return error.retryAfterMs === null || error.retryAfterMs > LONG_RATE_LIMIT_MS;
}

function retryAfterOf(error: LlmError): number | null {
  return error.kind === 'rate_limit' && error instanceof ProviderLlmError ? error.retryAfterMs : null;
}

/**
 * Which failure to report when every model failed: the rate limit that clears soonest (the chain
 * may be able to wait for it), otherwise the first failure (the model that was asked for).
 */
export function mostActionableFailure(failures: readonly LlmError[]): LlmError {
  let best: LlmError | null = null;
  let bestWait = Number.POSITIVE_INFINITY;
  for (const failure of failures) {
    const wait = retryAfterOf(failure);
    if (wait !== null && wait < bestWait) {
      best = failure;
      bestWait = wait;
    }
  }
  const first = failures[0];
  if (!first) throw new Error('mostActionableFailure needs at least one failure');
  return best ?? first;
}

/**
 * Request body for the Responses API (shared by OpenAI and xAI). No temperature: reasoning models
 * reject sampling parameters. `store: false` keeps prompts and answers out of the provider's
 * stored-responses feature.
 */
export function buildResponsesParams(
  opts: Pick<OpenAICompatibleProviderOptions, 'model' | 'tightLimits'>,
  req: LlmRequest,
): ResponsesParams {
  const input = req.messages
    .filter((m) => m.content.trim() !== '')
    .map((m) => ({ role: m.role, content: m.content }));
  const budget = opts.tightLimits ? Math.min(req.maxTokens, opts.tightLimits.maxOutputTokens) : req.maxTokens;
  const params: ResponsesParams = {
    model: opts.model,
    input,
    max_output_tokens: Math.max(16, Math.floor(budget)),
    store: false,
  };
  if (req.system.trim()) params.instructions = req.system;
  if (req.jsonSchema) {
    params.text = {
      format: {
        type: 'json_schema',
        name: safeSchemaName(req.jsonSchema.name),
        schema: toStrictJsonSchema(req.jsonSchema.schema, { requireAllProperties: true }),
        strict: true,
      },
    };
  }
  return params;
}

function codeFromApiCode(code: string | null | undefined): LlmErrorCode | undefined {
  switch (code) {
    case 'insufficient_quota':
      return 'insufficient_quota';
    case 'model_not_found':
      return 'model_not_found';
    case 'context_length_exceeded':
      return 'context_too_long';
    default:
      return undefined;
  }
}

function httpStatus(err: unknown): number | null {
  if (!(err instanceof APIError)) return null;
  const status: unknown = err.status;
  return typeof status === 'number' ? status : null;
}

/**
 * SDK error → LlmError, most specific class first. The result never carries the SDK error or its
 * message (OpenAI-style 401 bodies echo a masked key), only the status and a stable code.
 */
export function mapOpenAIError(err: unknown, providerId: CompatibleId, signal?: AbortSignal | null): LlmError {
  if (err instanceof LlmError) return err;
  const name = NAMES[providerId];
  const status = httpStatus(err);
  const make = (message: string, kind: LlmErrorKind, code?: LlmErrorCode): LlmError =>
    new ProviderLlmError(message, kind, providerId, {
      status,
      code,
      retryAfterMs: kind === 'rate_limit' ? retryAfterFromError(err) : null,
    });

  if (signal?.aborted || err instanceof APIUserAbortError || isAbortLike(err)) {
    return make(`The request to ${name} was cancelled.`, 'aborted');
  }
  if (err instanceof APIConnectionTimeoutError || isTimeoutLike(err)) return make(`${name} did not respond in time.`, 'timeout');
  if (err instanceof APIConnectionError) return make(`Could not connect to the ${name} API.`, 'network');
  if (err instanceof AuthenticationError) return make(`The ${name} API rejected the API key.`, 'auth');
  if (err instanceof PermissionDeniedError) {
    return make(`This API key is not allowed to use that ${name} model.`, 'auth', 'permission_denied');
  }
  if (err instanceof NotFoundError) return make(`The ${name} model was not found.`, 'bad_request', 'model_not_found');
  if (err instanceof RateLimitError) {
    return make(`The ${name} API rate limit was reached.`, 'rate_limit', codeFromApiCode(err.code));
  }
  if (err instanceof BadRequestError) {
    // xAI answers a wrong key with HTTP 400 ("Incorrect API key provided") instead of 401.
    if (err.code === 'invalid_api_key' || /\b(?:incorrect|invalid) api key\b/i.test(err.message)) {
      return make(`The ${name} API rejected the API key.`, 'auth');
    }
    return make(`The ${name} API rejected the request.`, 'bad_request', codeFromApiCode(err.code));
  }
  if (err instanceof InternalServerError) {
    const kind = kindFromStatus(status);
    return make(`The ${name} API had a server error.`, kind === 'unknown' ? 'server' : kind);
  }
  if (err instanceof APIError) {
    if (status === null) {
      // An `error` event inside a stream never reaches our event loop: the SDK throws it as an
      // APIError with no HTTP status, carrying only the event's code.
      const mapped = kindFromStreamCode(typeof err.code === 'string' ? err.code : null);
      return make(`${name} reported an error while answering (${mapped.kind}).`, mapped.kind, mapped.code);
    }
    const kind = kindFromStatus(status);
    return make(`The ${name} API returned an error (${kind}).`, kind, codeFromApiCode(err.code));
  }
  return make(`The ${name} request failed unexpectedly.`, 'unknown');
}

/** Error codes reported inside a stream (`error` event) or on a failed response object. */
function kindFromStreamCode(code: string | null | undefined): { kind: LlmErrorKind; code?: LlmErrorCode } {
  switch (code) {
    case 'rate_limit_exceeded':
      return { kind: 'rate_limit' };
    case 'insufficient_quota':
      return { kind: 'rate_limit', code: 'insufficient_quota' };
    case 'server_error':
      return { kind: 'server' };
    case 'invalid_api_key':
      return { kind: 'auth' };
    case 'model_not_found':
      return { kind: 'bad_request', code: 'model_not_found' };
    case 'context_length_exceeded':
      return { kind: 'bad_request', code: 'context_too_long' };
    case 'bio_policy':
    case 'misalignment_policy_violation':
    case 'content_filter':
      return { kind: 'refusal' };
    case 'invalid_prompt':
      return { kind: 'bad_request' };
    default:
      return { kind: code ? 'bad_request' : 'unknown' };
  }
}

function hasRefusal(response: ResponsesResult): boolean {
  for (const item of response.output) {
    if (item.type !== 'message') continue;
    for (const part of item.content) {
      if (part.type === 'refusal') return true;
    }
  }
  return false;
}

function responseText(response: ResponsesResult): string {
  let text = '';
  for (const item of response.output) {
    if (item.type !== 'message') continue;
    for (const part of item.content) {
      if (part.type === 'output_text') text += part.text;
    }
  }
  return text;
}

/** 'completed', or why it is not: 'max_tokens' (normalised from max_output_tokens), 'content_filter', … */
function stopReasonOf(response: ResponsesResult): string | null {
  if (response.status === 'incomplete') {
    const reason = response.incomplete_details?.reason;
    return reason === 'max_output_tokens' ? 'max_tokens' : (reason ?? 'incomplete');
  }
  return response.status ?? null;
}

export function createOpenAICompatibleProvider(opts: OpenAICompatibleProviderOptions): LlmProvider {
  const id = opts.id;
  const name = NAMES[id];
  const model = opts.model.trim();
  const baseURL = opts.baseURL ?? DEFAULT_BASE_URLS[id];
  let client: OpenAI | null = null;
  const getClient = (): OpenAI => {
    client ??= new OpenAI({
      apiKey: opts.apiKey,
      ...(baseURL ? { baseURL } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      // Never inherit the operator's organisation/project headers: the key may be a user's own.
      organization: null,
      project: null,
      maxRetries: 0,
      timeout: STREAM_REQUEST_TIMEOUT_MS,
      // Never let SDK debug logging (OPENAI_LOG) print prompts or answers.
      logLevel: 'off',
    });
    return client;
  };

  const fail = (kind: LlmErrorKind, message: string, code?: LlmErrorCode): LlmError =>
    new ProviderLlmError(message, kind, id, { code });

  const auxModel = opts.tightLimits?.auxModel?.trim();
  const modelFor = (req: LlmRequest): string => (req.purpose !== 'answer' && auxModel ? auxModel : model);
  const fallbackModels = (opts.fallbackModels ?? []).map((m) => m.trim()).filter(Boolean);
  const now = opts.now ?? Date.now;
  /** Models that recently reported a used-up allowance, and until when they are tried last. */
  const restingUntil = new Map<string, number>();

  /** The models to try for this request, best first; resting models go to the back of the queue. */
  function modelsFor(req: LlmRequest): string[] {
    const first = modelFor(req);
    if (fallbackModels.length === 0) return [first];
    const ordered = [...new Set([first, ...fallbackModels, model])];
    const at = now();
    const resting = (m: string): boolean => (restingUntil.get(m) ?? 0) > at;
    return [...ordered.filter((m) => !resting(m)), ...ordered.filter(resting)];
  }

  /**
   * Runs `attempt` with the request's model. When that model is out of allowance for a long time,
   * the next model gets the same request; any other failure is final. Nothing has been streamed
   * at this point (a 429 arrives instead of a response), so switching models is invisible.
   */
  async function withModelFallback<T>(req: LlmRequest, attempt: (useModel: string) => Promise<T>): Promise<T> {
    const failures: LlmError[] = [];
    for (const candidate of modelsFor(req)) {
      try {
        return await attempt(candidate);
      } catch (err) {
        const error = mapOpenAIError(err, id, req.signal);
        failures.push(error);
        if (!isLongRateLimit(error)) break;
        restingUntil.set(candidate, now() + Math.min(retryAfterOf(error) ?? MODEL_REST_MAX_MS, MODEL_REST_MAX_MS));
        logger.info({ provider: id, model: candidate, purpose: req.purpose }, 'model is out of allowance; trying the next model');
      }
    }
    throw mostActionableFailure(failures);
  }

  /** Throws for the ways a "successful" HTTP exchange can still be a failure. */
  function assertUsable(response: ResponsesResult): void {
    if (response.status === 'failed' || response.error) {
      const mapped = kindFromStreamCode(response.error?.code);
      throw fail(mapped.kind, `${name} could not complete the response (${mapped.kind}).`, mapped.code);
    }
    if (response.incomplete_details?.reason === 'content_filter' || hasRefusal(response)) {
      throw fail('refusal', `${name} declined to answer this request.`);
    }
  }

  async function* stream(req: LlmRequest): AsyncGenerator<LlmTextEvent, LlmStreamSummary> {
    let final: ResponsesResult | null = null;
    let used = model;
    try {
      // Streaming requests are not retried: the chain falls back to the next provider instead.
      const events = await withModelFallback(req, (useModel) => {
        used = useModel;
        return getClient().responses.create(
          { ...buildResponsesParams({ model: useModel, tightLimits: opts.tightLimits }, req), stream: true },
          { signal: req.signal ?? null, maxRetries: 0 },
        );
      });
      for await (const event of events) {
        switch (event.type) {
          case 'response.output_text.delta':
            if (event.delta) yield { type: 'text', text: event.delta };
            break;
          case 'response.completed':
          case 'response.incomplete':
          case 'response.failed':
            final = event.response;
            break;
          case 'response.refusal.done':
            throw fail('refusal', `${name} declined to answer this request.`);
          case 'error': {
            const mapped = kindFromStreamCode(event.code);
            throw fail(mapped.kind, `${name} reported an error while answering (${mapped.kind}).`, mapped.code);
          }
          default:
            // created / in_progress / reasoning…: alive, but nothing to show yet.
            yield KEEP_ALIVE;
        }
      }
    } catch (err) {
      throw mapOpenAIError(err, id, req.signal);
    }
    if (!final) {
      // The SDK ends the iteration quietly when the request is aborted.
      if (req.signal?.aborted) throw fail('aborted', `The request to ${name} was cancelled.`);
      throw fail('network', `The connection to ${name} closed before the answer finished.`);
    }
    assertUsable(final);
    return { model: final.model || used, stopReason: stopReasonOf(final) };
  }

  async function generate(req: LlmRequest): Promise<LlmResult> {
    let response: ResponsesResult;
    let used = model;
    try {
      response = await withModelFallback(req, (useModel) => {
        used = useModel;
        return getClient().responses.create(
          { ...buildResponsesParams({ model: useModel, tightLimits: opts.tightLimits }, req), stream: false },
          // On a tight tier a 429 is routine and the chain decides how long to wait; the SDK would
          // sleep through the retry-after on its own and run into the chain's deadline.
          { signal: req.signal ?? null, maxRetries: opts.tightLimits ? 0 : 2, timeout: GENERATE_REQUEST_TIMEOUT_MS },
        );
      });
    } catch (err) {
      throw mapOpenAIError(err, id, req.signal);
    }
    assertUsable(response);
    const served = response.model || used;
    return {
      providerId: id,
      label: servedModelLabel(id, model, served),
      model: served,
      text: responseText(response),
      stopReason: stopReasonOf(response),
    };
  }

  return {
    id,
    label: modelLabel(id, model),
    model,
    isLocal: false,
    prefersCompactPrompt: Boolean(opts.tightLimits),
    isAvailable: () =>
      Promise.resolve(
        opts.apiKey.trim()
          ? { ok: true, detail: null }
          : { ok: false, detail: 'No API key configured.', state: 'not_configured' as const },
      ),
    stream,
    generate,
  };
}
