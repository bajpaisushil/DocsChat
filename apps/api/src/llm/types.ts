import type { CloudProviderId, LlmProviderId, PrivacyMode, ProviderStatusDTO } from '@docschat/shared';

/* ================================================================================================
 * Generation-provider contracts
 *
 * Providers: anthropic (Claude, primary) → openai → xai (Grok) → groq → ollama (local, offline).
 * Each user may bring their own key per cloud provider (and pick its model) and reorder providers.
 * The chain tries them in order, skipping ones that are not configured, disabled by the user's
 * privacy mode, or cooling down after repeated failures (circuit breaker). If a provider fails
 * mid-answer the chain emits `reset` and the next provider starts over, so a user never sees a
 * half-answer stitched from two models. If every provider fails it throws AllProvidersFailedError
 * and the caller degrades to extractive "passages only" mode — retrieval never depends on an LLM.
 * ============================================================================================== */

export type { CloudProviderId, LlmProviderId };

/** A user's own key for a cloud provider. `model` overrides the default only for this key. */
export interface ProviderCredential {
  apiKey: string;
  model?: string | null;
}

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
}

export type LlmPurpose = 'answer' | 'rewrite' | 'overview' | 'title';

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  /** Output budget (includes thinking tokens for Claude). */
  maxTokens: number;
  purpose: LlmPurpose;
  /** Ask for JSON matching this JSON Schema (generate() only). Providers use native structured output when available. */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  /**
   * A smaller version of the same prompt (fewer, shorter passages). The chain sends it instead of
   * `system`/`messages` to providers that prefer a compact prompt: small local models and API
   * tiers with a tight tokens-per-minute allowance.
   */
  compact?: { system: string; messages: LlmMessage[] };
  signal?: AbortSignal;
}

/**
 * A streamed text delta. An event with an EMPTY `text` is a keep-alive: the provider is connected
 * and working (e.g. the model is thinking) but has no visible text yet. The chain uses keep-alives
 * only as a sign of life and never forwards them.
 */
export interface LlmTextEvent {
  type: 'text';
  text: string;
}

/**
 * Optional return value of a provider's `stream()` generator (the value carried by the final
 * `{ done: true }` step): what the server reported once the stream finished.
 */
export interface LlmStreamSummary {
  /** Model id actually used (may differ from the requested one after a server-side fallback). */
  model: string;
  stopReason: string | null;
}

export interface LlmResult {
  providerId: LlmProviderId;
  /** Human label, e.g. "Claude Opus 5.5". */
  label: string;
  /** Model id actually used (may differ from the requested one after a server-side fallback). */
  model: string;
  text: string;
  stopReason: string | null;
}

export type LlmErrorKind =
  | 'not_configured' // no key / model not installed
  | 'auth' // invalid key (don't retry for a while)
  | 'rate_limit'
  | 'overloaded'
  | 'timeout' // includes first-token timeout
  | 'network'
  | 'refusal' // model declined (after server-side fallback, if any)
  | 'bad_request'
  | 'server'
  | 'aborted' // caller cancelled — do NOT fall back
  | 'unknown';

export class LlmError extends Error {
  constructor(
    message: string,
    readonly kind: LlmErrorKind,
    readonly providerId: LlmProviderId,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'LlmError';
  }
}

export interface LlmProvider {
  readonly id: LlmProviderId;
  /** e.g. "Claude Opus 5.5", "OpenAI gpt-5-mini", "qwen2.5:3b (local)". */
  readonly label: string;
  readonly model: string;
  /** true for providers that keep data on this server (ollama). */
  readonly isLocal: boolean;
  /** true when the provider should get `LlmRequest.compact` (when the caller supplied one). */
  readonly prefersCompactPrompt?: boolean;
  /**
   * Key present / model installed / server reachable. Must be cheap (cache network checks ≥10 s).
   * When not ok, `state` may say why: 'not_configured' (e.g. local model not installed) or
   * 'unavailable' (e.g. server unreachable). Omitted = 'unavailable'.
   */
  isAvailable(): Promise<{ ok: boolean; detail: string | null; state?: 'not_configured' | 'unavailable' }>;
  /**
   * Streams text deltas. Throws LlmError. Must stop promptly when req.signal aborts.
   * Implementations may be async generators that RETURN an LlmStreamSummary when the stream ends.
   */
  stream(req: LlmRequest): AsyncIterable<LlmTextEvent>;
  /** Non-streaming convenience (used for rewriting, titles, overviews). Throws LlmError. */
  generate(req: LlmRequest): Promise<LlmResult>;
}

export interface ChainOptions {
  privacyMode: PrivacyMode;
  signal?: AbortSignal;
  /**
   * Bring-your-own keys for this user. A user key replaces the server key for that provider and
   * may carry a model override; failures with a user key never trip the server key's breaker.
   */
  userCredentials?: Partial<Record<CloudProviderId, ProviderCredential>>;
  /** This user's preferred provider order (defaults to config LLM_ORDER). */
  order?: LlmProviderId[];
}

export type ChainStreamEvent =
  | { type: 'provider'; providerId: LlmProviderId; label: string; model: string }
  | { type: 'text'; text: string }
  /** Throw away text streamed so far — the provider failed mid-answer and the next one restarts. */
  | { type: 'reset'; reason: string }
  | { type: 'fallback'; from: string; to: string; reason: string }
  /** Every provider failed, but this one only asked us to slow down: the chain waits, then retries it. */
  | { type: 'waiting'; providerId: LlmProviderId; label: string; waitMs: number }
  | {
      type: 'done';
      providerId: LlmProviderId;
      label: string;
      model: string;
      text: string;
      stopReason: string | null;
      /** Why a non-first provider answered, e.g. "Claude Opus 5.5 was rate limited". null if the first choice answered. */
      fallbackReason: string | null;
    };

export class AllProvidersFailedError extends Error {
  constructor(readonly attempts: Array<{ providerId: LlmProviderId; label: string; reason: string }>) {
    super(
      attempts.length
        ? `All AI providers failed: ${attempts.map((a) => `${a.label}: ${a.reason}`).join('; ')}`
        : 'No AI provider is configured.',
    );
    this.name = 'AllProvidersFailedError';
  }
}

export interface LlmChain {
  /** Streams from the first healthy provider, falling back on failure. Throws AllProvidersFailedError. */
  stream(req: LlmRequest, opts: ChainOptions): AsyncGenerator<ChainStreamEvent>;
  /** Non-streaming with the same fallback semantics. Throws AllProvidersFailedError. */
  generate(req: LlmRequest, opts: ChainOptions): Promise<LlmResult & { fallbackReason: string | null }>;
  /** For the settings screen (reflects the user's keys/order when given). */
  status(opts: Omit<ChainOptions, 'signal'>): Promise<ProviderStatusDTO[]>;
  /** Validate a key with a tiny real request ("reply with OK"). Never throws. */
  testCredential(
    provider: CloudProviderId,
    credential: ProviderCredential | null,
  ): Promise<{ ok: boolean; message: string; model: string }>;
}
