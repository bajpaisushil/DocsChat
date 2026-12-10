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
import { ProviderLlmError, isAbortLike, isTimeoutLike, kindFromStatus, type LlmErrorCode } from './errors.js';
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

type CompatibleId = 'openai' | 'xai';

export interface OpenAICompatibleProviderOptions {
  id: CompatibleId;
  apiKey: string;
  model: string;
  baseURL?: string;
  /** Optional override (tests). */
  fetch?: typeof globalThis.fetch;
}

type ResponsesParams = OpenAI.Responses.ResponseCreateParamsNonStreaming;
type ResponsesResult = OpenAI.Responses.Response;

const NAMES: Record<CompatibleId, string> = { openai: 'OpenAI', xai: 'Grok' };
/** Generous transport ceilings; the chain enforces the real first-token / idle / attempt timeouts. */
const STREAM_REQUEST_TIMEOUT_MS = 10 * 60_000;
const GENERATE_REQUEST_TIMEOUT_MS = 120_000;
const KEEP_ALIVE: LlmTextEvent = { type: 'text', text: '' };

/**
 * Request body for the Responses API (shared by OpenAI and xAI). No temperature: reasoning models
 * reject sampling parameters. `store: false` keeps prompts and answers out of the provider's
 * stored-responses feature.
 */
export function buildResponsesParams(
  opts: Pick<OpenAICompatibleProviderOptions, 'model'>,
  req: LlmRequest,
): ResponsesParams {
  const input = req.messages
    .filter((m) => m.content.trim() !== '')
    .map((m) => ({ role: m.role, content: m.content }));
  const params: ResponsesParams = {
    model: opts.model,
    input,
    max_output_tokens: Math.max(16, Math.floor(req.maxTokens)),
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
    new ProviderLlmError(message, kind, providerId, { status, code });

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
  const baseURL = opts.baseURL ?? (id === 'xai' ? config.XAI_BASE_URL : config.OPENAI_BASE_URL);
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
    try {
      // Streaming requests are not retried: the chain falls back to the next provider instead.
      const events = await getClient().responses.create(
        { ...buildResponsesParams({ model }, req), stream: true },
        { signal: req.signal ?? null, maxRetries: 0 },
      );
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
    return { model: final.model || model, stopReason: stopReasonOf(final) };
  }

  async function generate(req: LlmRequest): Promise<LlmResult> {
    let response: ResponsesResult;
    try {
      response = await getClient().responses.create(
        { ...buildResponsesParams({ model }, req), stream: false },
        { signal: req.signal ?? null, maxRetries: 2, timeout: GENERATE_REQUEST_TIMEOUT_MS },
      );
    } catch (err) {
      throw mapOpenAIError(err, id, req.signal);
    }
    assertUsable(response);
    const served = response.model || model;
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
