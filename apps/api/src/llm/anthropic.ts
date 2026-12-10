import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  CredentialsError,
  GatewayTimeoutError,
  InternalServerError,
  NotFoundError,
  OverloadedError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  RequestTimeoutError,
  ServiceUnavailableError,
} from '@anthropic-ai/sdk';
import {
  ProviderLlmError,
  isAbortLike,
  isTimeoutLike,
  kindFromStatus,
  retryAfterFromError,
  type LlmErrorCode,
} from './errors.js';
import { toStrictJsonSchema } from './json-schema.js';
import { modelLabel, servedModelLabel } from './labels.js';
import {
  LlmError,
  type LlmErrorKind,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
  type LlmStreamSummary,
  type LlmTextEvent,
} from './types.js';

export type AnthropicEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface AnthropicProviderOptions {
  apiKey: string;
  model: string;
  /** Effort for answers. Rewrites, titles and overviews always run at "low". */
  effort: AnthropicEffort;
  /** Optional overrides (tests, gateways). */
  baseURL?: string;
  fetch?: typeof globalThis.fetch;
}

type BetaCreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type BetaOutputConfig = NonNullable<BetaCreateParams['output_config']>;

const ID = 'anthropic' as const;
/** Opt-in beta: when Claude declines a request, the API retries it on a substitute model in the same call. */
export const SERVER_SIDE_FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** Generous transport ceilings; the chain enforces the real first-token / idle / attempt timeouts. */
const STREAM_REQUEST_TIMEOUT_MS = 10 * 60_000;
const GENERATE_REQUEST_TIMEOUT_MS = 120_000;

const KEEP_ALIVE: LlmTextEvent = { type: 'text', text: '' };

/** Haiku has no server-side refusal fallback, so neither the beta header nor `fallbacks` is sent. */
export function supportsServerSideFallback(model: string): boolean {
  return !/^claude-haiku-/i.test(model.trim());
}

/**
 * The effort level to send, or undefined to omit `output_config.effort`. Current models accept all
 * five levels; a user may also type an older id with their own key, where effort is unsupported
 * (Claude 3.x, Haiku 4.5, Sonnet 4.5 and earlier 4.x) or capped (Opus 4.5: up to "high";
 * Opus/Sonnet 4.6: no "xhigh").
 */
export function effortForModel(model: string, wanted: AnthropicEffort): AnthropicEffort | undefined {
  const id = model.trim().toLowerCase();
  if (/^claude-(?:[23](?:[.-]|$)|instant|haiku-4-5|sonnet-4-5|(?:opus|sonnet)-4-[01](?:-|$)|(?:opus|sonnet)-4-\d{8})/.test(id)) {
    return undefined;
  }
  if (/^claude-opus-4-5/.test(id)) return wanted === 'xhigh' || wanted === 'max' ? 'high' : wanted;
  if (/^claude-(?:opus|sonnet)-4-6/.test(id)) return wanted === 'xhigh' ? 'high' : wanted;
  return wanted;
}

/** No assistant prefill (rejected by current models) and no empty turns. */
function toMessages(messages: LlmMessage[]): BetaCreateParams['messages'] {
  const cleaned = messages.filter((m) => m.content.trim() !== '').map((m) => ({ role: m.role, content: m.content }));
  while (cleaned.length > 0 && cleaned[cleaned.length - 1]?.role === 'assistant') cleaned.pop();
  return cleaned;
}

/**
 * The exact request body for one call. Never includes temperature / top_p / top_k, a thinking
 * budget or assistant prefill: current Claude models reject all of them. Thinking is always on;
 * its depth is controlled with `output_config.effort`.
 */
export function buildAnthropicParams(
  opts: Pick<AnthropicProviderOptions, 'model' | 'effort'>,
  req: LlmRequest,
): BetaCreateParams {
  const messages = toMessages(req.messages);
  if (messages.length === 0) {
    throw new ProviderLlmError('The request has no user message.', 'bad_request', ID);
  }
  const outputConfig: BetaOutputConfig = {};
  const effort = effortForModel(opts.model, req.purpose === 'answer' ? opts.effort : 'low');
  if (effort) outputConfig.effort = effort;
  if (req.jsonSchema) {
    outputConfig.format = { type: 'json_schema', schema: toStrictJsonSchema(req.jsonSchema.schema) };
  }

  const params: BetaCreateParams = {
    model: opts.model,
    max_tokens: Math.max(1, Math.floor(req.maxTokens)),
    messages,
  };
  if (req.system.trim()) params.system = req.system;
  if (Object.keys(outputConfig).length > 0) params.output_config = outputConfig;
  if (supportsServerSideFallback(opts.model)) {
    params.betas = [SERVER_SIDE_FALLBACK_BETA];
    params.fallbacks = 'default';
  }
  return params;
}

function kindFromErrorType(type: string | null): { kind: LlmErrorKind; code?: LlmErrorCode } | null {
  switch (type) {
    case 'authentication_error':
      return { kind: 'auth' };
    case 'permission_error':
      return { kind: 'auth', code: 'permission_denied' };
    case 'billing_error':
      return { kind: 'rate_limit', code: 'insufficient_quota' };
    case 'rate_limit_error':
      return { kind: 'rate_limit' };
    case 'overloaded_error':
      return { kind: 'overloaded' };
    case 'timeout_error':
      return { kind: 'timeout' };
    case 'api_error':
      return { kind: 'server' };
    case 'not_found_error':
      return { kind: 'bad_request', code: 'model_not_found' };
    case 'invalid_request_error':
    case 'conflict_error':
      return { kind: 'bad_request' };
    default:
      return null;
  }
}

function httpStatus(err: unknown): number | null {
  if (!(err instanceof APIError)) return null;
  const status: unknown = err.status;
  return typeof status === 'number' ? status : null;
}

/**
 * SDK error → LlmError, most specific class first. The result never carries the SDK error or its
 * message (they may echo masked keys or request content), only the status and a stable code.
 */
export function mapAnthropicError(err: unknown, signal?: AbortSignal | null): LlmError {
  if (err instanceof LlmError) return err;
  const status = httpStatus(err);
  const make = (message: string, kind: LlmErrorKind, code?: LlmErrorCode): LlmError =>
    new ProviderLlmError(message, kind, ID, {
      status,
      code,
      retryAfterMs: kind === 'rate_limit' ? retryAfterFromError(err) : null,
    });

  if (signal?.aborted || err instanceof APIUserAbortError || isAbortLike(err)) {
    return make('The request to Claude was cancelled.', 'aborted');
  }
  if (err instanceof APIConnectionTimeoutError || isTimeoutLike(err)) return make('Claude did not respond in time.', 'timeout');
  if (err instanceof APIConnectionError) return make('Could not connect to the Claude API.', 'network');
  if (err instanceof AuthenticationError) return make('The Claude API rejected the API key.', 'auth');
  if (err instanceof PermissionDeniedError) {
    return make('This API key is not allowed to use that Claude model.', 'auth', 'permission_denied');
  }
  if (err instanceof PaymentRequiredError) {
    return make('The Claude account has a billing problem.', 'rate_limit', 'insufficient_quota');
  }
  if (err instanceof NotFoundError) return make('The Claude model was not found.', 'bad_request', 'model_not_found');
  if (err instanceof RateLimitError) return make('The Claude API rate limit was reached.', 'rate_limit');
  if (err instanceof OverloadedError || err instanceof ServiceUnavailableError) {
    return make('The Claude API is overloaded.', 'overloaded');
  }
  if (err instanceof GatewayTimeoutError || err instanceof RequestTimeoutError) {
    return make('The Claude API timed out.', 'timeout');
  }
  if (err instanceof InternalServerError) return make('The Claude API had a server error.', 'server');
  if (err instanceof BadRequestError) {
    const byType = err.type === 'billing_error' ? kindFromErrorType(err.type) : null;
    return make('The Claude API rejected the request.', byType?.kind ?? 'bad_request', byType?.code);
  }
  if (err instanceof APIError) {
    // Errors delivered inside an open stream have no HTTP status, only an error type.
    const byType = kindFromErrorType(err.type);
    const kind = byType?.kind ?? kindFromStatus(status);
    return make(`The Claude API returned an error (${kind}).`, kind, byType?.code);
  }
  if (err instanceof CredentialsError) return make('No Claude API key is available.', 'not_configured');
  return make('The Claude request failed unexpectedly.', 'unknown');
}

function refusal(): LlmError {
  return new ProviderLlmError('Claude declined to answer this request.', 'refusal', ID, { status: 200 });
}

function messageText(message: BetaMessage): string {
  let text = '';
  for (const block of message.content) {
    if (block.type === 'text') text += block.text;
  }
  return text;
}

export function createAnthropicProvider(opts: AnthropicProviderOptions): LlmProvider {
  const model = opts.model.trim();
  const settings = { model, effort: opts.effort };
  let client: Anthropic | null = null;
  const getClient = (): Anthropic => {
    client ??= new Anthropic({
      apiKey: opts.apiKey,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      maxRetries: 0,
      timeout: STREAM_REQUEST_TIMEOUT_MS,
      // Never let SDK debug logging (ANTHROPIC_LOG) print prompts or answers.
      logLevel: 'off',
    });
    return client;
  };

  async function* stream(req: LlmRequest): AsyncGenerator<LlmTextEvent, LlmStreamSummary> {
    let message: BetaMessage;
    try {
      // Streaming requests are not retried: the chain falls back to the next provider instead.
      const events = getClient().beta.messages.stream(buildAnthropicParams(settings, req), {
        signal: req.signal ?? null,
        maxRetries: 0,
      });
      try {
        for await (const event of events) {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            if (event.delta.text) yield { type: 'text', text: event.delta.text };
          } else {
            // message_start, thinking, a fallback boundary…: alive, but nothing to show yet.
            yield KEEP_ALIVE;
          }
        }
        message = await events.finalMessage();
      } finally {
        if (!events.ended) events.abort();
      }
    } catch (err) {
      throw mapAnthropicError(err, req.signal);
    }
    // A refusal is an HTTP 200: without this check a declined or cut-off answer would pass as complete.
    if (message.stop_reason === 'refusal') throw refusal();
    return { model: message.model || model, stopReason: message.stop_reason };
  }

  async function generate(req: LlmRequest): Promise<LlmResult> {
    let message: BetaMessage;
    try {
      message = await getClient().beta.messages.create(buildAnthropicParams(settings, req), {
        signal: req.signal ?? null,
        maxRetries: 2,
        timeout: GENERATE_REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      throw mapAnthropicError(err, req.signal);
    }
    if (message.stop_reason === 'refusal') throw refusal();
    const served = message.model || model;
    return {
      providerId: ID,
      label: servedModelLabel(ID, model, served),
      model: served,
      text: messageText(message),
      stopReason: message.stop_reason,
    };
  }

  return {
    id: ID,
    label: modelLabel(ID, model),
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
