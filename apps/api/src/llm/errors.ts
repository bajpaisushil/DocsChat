import { LlmError, type LlmErrorKind, type LlmProviderId } from './types.js';

/**
 * Stable, log-safe facts about a provider failure. We deliberately never keep the provider's raw
 * error message or the SDK error object (`cause`): they can echo masked keys or request content,
 * and loggers serialise cause chains.
 */
export type LlmErrorCode =
  | 'model_not_found'
  | 'insufficient_quota'
  | 'permission_denied'
  | 'context_too_long'
  | 'empty_response';

/** An LlmError that also carries the HTTP status and a stable code, for friendlier messages. */
export class ProviderLlmError extends LlmError {
  readonly status: number | null;
  readonly code: LlmErrorCode | null;
  /** How long the provider asked us to wait before trying again (its `retry-after` header), if it said. */
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    kind: LlmErrorKind,
    providerId: LlmProviderId,
    detail: { status?: number | null; code?: LlmErrorCode | null; retryAfterMs?: number | null } = {},
  ) {
    super(message, kind, providerId);
    this.status = detail.status ?? null;
    this.code = detail.code ?? null;
    this.retryAfterMs = detail.retryAfterMs ?? null;
  }
}

const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;

/**
 * A `retry-after` header value in milliseconds. Accepts seconds ("12", "7.5") or an HTTP date.
 * Returns null when the header is absent or unreadable.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  const raw = value?.trim();
  if (!raw) return null;
  let ms: number;
  if (/^\d+(?:\.\d+)?$/.test(raw)) ms = Number(raw) * 1000;
  else {
    const at = Date.parse(raw);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  if (!Number.isFinite(ms)) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(ms)));
}

/** Reads `retry-after` from an SDK error's response headers (both SDKs expose a `Headers` object). */
export function retryAfterFromError(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null;
  const headers: unknown = (err as { headers?: unknown }).headers;
  if (!(headers instanceof Headers)) return null;
  return parseRetryAfter(headers.get('retry-after'));
}

/** HTTP status → failure kind, for errors the SDK classes did not classify. */
export function kindFromStatus(status: number | null | undefined): LlmErrorKind {
  if (status == null) return 'unknown';
  if (status === 401 || status === 403) return 'auth';
  if (status === 402 || status === 429) return 'rate_limit';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 503 || status === 529) return 'overloaded';
  if (status >= 500) return 'server';
  if (status >= 400) return 'bad_request';
  return 'unknown';
}

/** True for the errors `fetch` / AbortController raise when a request is cancelled. */
export function isAbortLike(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'APIUserAbortError');
}

/** True for the error `AbortSignal.timeout()` raises. */
export function isTimeoutLike(err: unknown): boolean {
  return err instanceof Error && err.name === 'TimeoutError';
}

interface KindText {
  /** Follows a label: "Claude Opus 5.5 was rate limited". */
  sentence: string;
  /** Stands alone after a label and a colon: "Claude Opus 5.5: rate limited". */
  short: string;
}

const KIND_TEXT: Record<LlmErrorKind, KindText> = {
  not_configured: { sentence: 'is not set up', short: 'not set up' },
  auth: { sentence: 'rejected the API key', short: 'API key rejected' },
  rate_limit: { sentence: 'was rate limited', short: 'rate limited' },
  overloaded: { sentence: 'was overloaded', short: 'overloaded' },
  timeout: { sentence: 'took too long to respond', short: 'timed out' },
  network: { sentence: 'could not be reached', short: 'could not be reached' },
  refusal: { sentence: 'declined to answer', short: 'declined to answer' },
  bad_request: { sentence: 'rejected the request', short: 'request rejected' },
  server: { sentence: 'had a server error', short: 'server error' },
  aborted: { sentence: 'was cancelled', short: 'cancelled' },
  unknown: { sentence: 'failed unexpectedly', short: 'unexpected error' },
};

const CODE_TEXT: Partial<Record<LlmErrorCode, KindText>> = {
  model_not_found: { sentence: 'does not have that model', short: 'model not found' },
  insufficient_quota: { sentence: 'is out of quota', short: 'out of quota' },
  permission_denied: { sentence: 'does not allow this key to use that model', short: 'key not allowed' },
  context_too_long: { sentence: 'could not fit the request', short: 'request too long' },
  empty_response: { sentence: 'returned an empty answer', short: 'empty answer' },
};

/** Human-readable failure text built only from the kind/code: safe to show and to log. */
export function describeFailure(err: unknown): KindText & { kind: LlmErrorKind } {
  if (err instanceof LlmError) {
    const byCode = err instanceof ProviderLlmError && err.code ? CODE_TEXT[err.code] : undefined;
    return { ...(byCode ?? KIND_TEXT[err.kind]), kind: err.kind };
  }
  return { ...KIND_TEXT.unknown, kind: 'unknown' };
}
