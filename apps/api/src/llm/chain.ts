import { createHash } from 'node:crypto';
import type { CloudProviderId, ProviderState, ProviderStatusDTO } from '@docschat/shared';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { createAnthropicProvider } from './anthropic.js';
import { ProviderLlmError, describeFailure } from './errors.js';
import { PROVIDER_LABELS, modelLabel, servedModelLabel } from './labels.js';
import { getActiveLocalModel, peekActiveLocalModel } from './ollama-admin.js';
import { createOllamaProvider } from './ollama.js';
import { createOpenAICompatibleProvider } from './openai-compatible.js';
import {
  AllProvidersFailedError,
  LlmError,
  type ChainOptions,
  type ChainStreamEvent,
  type LlmChain,
  type LlmErrorKind,
  type LlmProvider,
  type LlmProviderId,
  type LlmPurpose,
  type LlmRequest,
  type LlmResult,
  type LlmStreamSummary,
  type LlmTextEvent,
  type ProviderCredential,
} from './types.js';

/* ================================================================================================
 * The never-fail generation chain.
 *
 * Tries providers in the user's order (default LLM_ORDER), skipping ones that are not configured,
 * switched off by local-only privacy mode, unavailable, or cooling down after repeated failures.
 * A provider that fails mid-answer triggers `reset` and the next provider starts over. When
 * every provider has failed the chain throws AllProvidersFailedError and the caller shows passages.
 * ============================================================================================== */

export interface ChainTimeouts {
  /** No sign of life (no stream event at all) within this time → fall back. */
  cloudFirstTokenMs: number;
  localFirstTokenMs: number;
  /**
   * Hard cap on the wait for the first visible text once the provider has shown it is alive
   * (keep-alive events while a reasoning model thinks). Without keep-alives the first-token
   * timeout above is what applies.
   */
  cloudFirstTextMs: number;
  localFirstTextMs: number;
  /** Longest silence allowed between two stream events once text is flowing. */
  cloudIdleMs: number;
  localIdleMs: number;
  /** Per-attempt limit for generate() (non-streaming). */
  cloudGenerateMs: number;
  localGenerateMs: number;
}

export const DEFAULT_CHAIN_TIMEOUTS: ChainTimeouts = {
  cloudFirstTokenMs: 25_000,
  localFirstTokenMs: 90_000,
  cloudFirstTextMs: 90_000,
  localFirstTextMs: 240_000,
  cloudIdleMs: 30_000,
  localIdleMs: 60_000,
  cloudGenerateMs: 30_000,
  localGenerateMs: 120_000,
};

export type MakeProvider = (id: LlmProviderId, credential: ProviderCredential | null) => LlmProvider | null;

export interface LlmChainDeps {
  /**
   * Builds the provider for one request. `credential` is the user's own key (and optional model),
   * or null to use the server's key and model. Returns null when the provider is not configured.
   */
  makeProvider?: MakeProvider;
  /** Clock for the circuit breaker (injected in tests). */
  now?: () => number;
  timeouts?: Partial<ChainTimeouts>;
  /** How long to wait out a provider's rate limit, per purpose (see RATE_LIMIT_PATIENCE_MS). */
  rateLimitPatienceMs?: Partial<Record<LlmPurpose, number>>;
  /** Abortable sleep (injected in tests). */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
}

/**
 * When every provider has failed but one of them only said "slow down, retry in N seconds", the
 * chain waits up to this long (in total) and tries that provider again before giving up. A short
 * wait beats falling back to passages only; a rewrite or title is not worth waiting for. One
 * minute for answers, because per-minute allowances refill completely in that time.
 */
export const RATE_LIMIT_PATIENCE_MS: Readonly<Record<LlmPurpose, number>> = {
  answer: 60_000,
  overview: 30_000,
  rewrite: 0,
  title: 0,
};
/** Added to the provider's retry-after so the retry does not arrive a moment too early. */
const RATE_LIMIT_PADDING_MS = 400;
const RATE_LIMIT_BACKOFF_CAP_MS = 10_000;
/**
 * Output budget on Groq's free tier, which counts the requested output against its 8,000
 * tokens-a-minute allowance: with the default 8,000 a request could never be admitted.
 */
const GROQ_FREE_TIER_OUTPUT_TOKENS = 2000;

const ALL_PROVIDER_IDS: readonly LlmProviderId[] = ['anthropic', 'openai', 'xai', 'groq', 'ollama'];
const EXTRACTIVE_LABEL = PROVIDER_LABELS.extractive;

/* ------------------------------------------------------------------------------------------------
 * Circuit breaker: 3 consecutive failures → open 60 s; a rejected key → open 10 min. After the open
 * period one request at a time may probe the provider (half-open): success closes the breaker, a
 * failure opens it again.
 * ---------------------------------------------------------------------------------------------- */

export const BREAKER = {
  failureThreshold: 3,
  openMs: 60_000,
  authOpenMs: 10 * 60_000,
  /** A probe that never reported back (abandoned stream) stops blocking after this long. */
  staleProbeMs: 3 * 60_000,
  /** How long a past failure keeps showing as "unavailable" in status(). */
  recentFailureMs: 5 * 60_000,
} as const;

interface BreakerEntry {
  failures: number;
  openUntil: number;
  probingSince: number | null;
  lastKind: LlmErrorKind;
  lastFailureAt: number;
}

interface BreakerView {
  open: boolean;
  retryInMs: number;
  lastKind: LlmErrorKind | null;
  recentFailure: boolean;
}

class CircuitBreaker {
  private readonly entries = new Map<string, BreakerEntry>();

  constructor(private readonly now: () => number) {}

  /** May a request go to this provider now? Marks the request as the probe when half-open. */
  begin(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.openUntil === 0) return true;
    const now = this.now();
    if (now < entry.openUntil) return false;
    if (entry.probingSince !== null && now - entry.probingSince < BREAKER.staleProbeMs) return false;
    entry.probingSince = now;
    return true;
  }

  success(key: string): void {
    this.entries.delete(key);
  }

  failure(key: string, kind: LlmErrorKind): void {
    const now = this.now();
    const entry = this.entries.get(key) ?? { failures: 0, openUntil: 0, probingSince: null, lastKind: kind, lastFailureAt: now };
    entry.failures += 1;
    entry.probingSince = null;
    entry.lastKind = kind;
    entry.lastFailureAt = now;
    if (kind === 'auth') entry.openUntil = now + BREAKER.authOpenMs;
    else if (entry.failures >= BREAKER.failureThreshold) entry.openUntil = now + BREAKER.openMs;
    this.entries.set(key, entry);
    if (this.entries.size > 2_000) this.prune(now);
  }

  /** The attempt ended without a verdict (cancelled, or the model declined): free the probe slot. */
  release(key: string): void {
    const entry = this.entries.get(key);
    if (entry) entry.probingSince = null;
  }

  inspect(key: string): BreakerView {
    const entry = this.entries.get(key);
    if (!entry) return { open: false, retryInMs: 0, lastKind: null, recentFailure: false };
    const now = this.now();
    return {
      open: now < entry.openUntil,
      retryInMs: Math.max(0, entry.openUntil - now),
      lastKind: entry.lastKind,
      recentFailure: now - entry.lastFailureAt < BREAKER.recentFailureMs,
    };
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now >= entry.openUntil && now - entry.lastFailureAt > BREAKER.authOpenMs) this.entries.delete(key);
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------------- */

interface Candidate {
  id: LlmProviderId;
  provider: LlmProvider | null;
  isLocal: boolean;
  keySource: 'user' | 'server' | null;
  breakerKey: string;
}

interface FailureNote {
  providerId: LlmProviderId;
  label: string;
  /** "rate limited" */
  short: string;
  /** "was rate limited" */
  sentence: string;
}

const PAUSED = { short: 'paused after repeated errors', sentence: 'is paused after repeated errors' };

function normalizeOrder(order: LlmProviderId[] | undefined): LlmProviderId[] {
  const source = order && order.length > 0 ? order : config.llmOrder;
  const valid = source.filter((id) => ALL_PROVIDER_IDS.includes(id));
  return [...new Set(valid)];
}

function usableCredential(credential: ProviderCredential | null | undefined): ProviderCredential | null {
  const apiKey = credential?.apiKey.trim();
  if (!apiKey) return null;
  return { apiKey, model: credential?.model?.trim() || null };
}

function keyFingerprint(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 8);
}

function serverModel(id: LlmProviderId): string {
  switch (id) {
    case 'anthropic':
      return config.ANTHROPIC_MODEL;
    case 'openai':
      return config.OPENAI_MODEL;
    case 'xai':
      return config.XAI_MODEL;
    case 'groq':
      return config.GROQ_MODEL;
    case 'ollama':
      return peekActiveLocalModel();
  }
}

/** Real providers: the server's keys from config, or one user's own key for a single request. */
function createDefaultMakeProvider(): MakeProvider {
  const serverProviders = new Map<LlmProviderId, LlmProvider | null>();

  const build = (id: LlmProviderId, credential: ProviderCredential | null): LlmProvider | null => {
    // A model override only ever applies together with the user's own key.
    const model = credential?.model || serverModel(id);
    switch (id) {
      case 'anthropic': {
        const apiKey = credential?.apiKey ?? config.ANTHROPIC_API_KEY;
        return apiKey ? createAnthropicProvider({ apiKey, model, effort: config.ANTHROPIC_EFFORT }) : null;
      }
      case 'openai': {
        const apiKey = credential?.apiKey ?? config.OPENAI_API_KEY;
        return apiKey ? createOpenAICompatibleProvider({ id, apiKey, model, baseURL: config.OPENAI_BASE_URL }) : null;
      }
      case 'xai': {
        const apiKey = credential?.apiKey ?? config.XAI_API_KEY;
        return apiKey ? createOpenAICompatibleProvider({ id, apiKey, model, baseURL: config.XAI_BASE_URL }) : null;
      }
      case 'groq': {
        const apiKey = credential?.apiKey ?? config.GROQ_API_KEY;
        if (!apiKey) return null;
        return createOpenAICompatibleProvider({
          id,
          apiKey,
          model,
          baseURL: config.GROQ_BASE_URL,
          fallbackModels: config.groqFallbackModels,
          ...(config.GROQ_FREE_TIER
            ? { tightLimits: { maxOutputTokens: GROQ_FREE_TIER_OUTPUT_TOKENS, auxModel: config.GROQ_AUX_MODEL } }
            : {}),
        });
      }
      case 'ollama':
        if (!config.LOCAL_LLM_ENABLED) return null;
        return createOllamaProvider({
          baseUrl: config.OLLAMA_URL,
          getModel: getActiveLocalModel,
          initialModel: peekActiveLocalModel(),
        });
    }
  };

  return (id, credential) => {
    // Providers built around a user's key are never cached or shared between requests.
    if (credential) return build(id, credential);
    if (!serverProviders.has(id)) serverProviders.set(id, build(id, null));
    return serverProviders.get(id) ?? null;
  };
}

function toLlmError(err: unknown, providerId: LlmProviderId): LlmError {
  if (err instanceof LlmError) return err;
  return new ProviderLlmError('The AI provider failed unexpectedly.', 'unknown', providerId);
}

function cancelled(providerId: LlmProviderId): LlmError {
  return new ProviderLlmError('The request was cancelled.', 'aborted', providerId);
}

function emptyAnswer(providerId: LlmProviderId): LlmError {
  return new ProviderLlmError('The AI provider returned an empty answer.', 'unknown', providerId, {
    code: 'empty_response',
  });
}

/** One signal that aborts when either the chain options' or the request's signal does. */
function callerSignal(req: LlmRequest, opts: { signal?: AbortSignal }): AbortSignal | undefined {
  if (opts.signal && req.signal && opts.signal !== req.signal) return AbortSignal.any([opts.signal, req.signal]);
  return opts.signal ?? req.signal;
}

/**
 * Settles with `pending`, unless `ms` passes first (rejects with `onTimeout()`) or the caller
 * aborts (rejects as cancelled). A late rejection of `pending` is swallowed, never unhandled.
 */
function withDeadline<T>(
  pending: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
  onTimeout: () => LlmError,
  onAbort: () => LlmError,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const abortListener = (): void => settle(() => reject(onAbort()));
    function settle(finish: () => void): void {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abortListener);
      finish();
    }
    if (signal?.aborted) {
      abortListener();
      pending.catch(() => undefined);
      return;
    }
    timer = setTimeout(() => settle(() => reject(onTimeout())), Math.max(0, ms));
    signal?.addEventListener('abort', abortListener, { once: true });
    pending.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error instanceof Error ? error : new Error('provider failed'))),
    );
  });
}

function asSummary(value: unknown): LlmStreamSummary | null {
  if (typeof value !== 'object' || value === null) return null;
  const { model, stopReason } = value as { model?: unknown; stopReason?: unknown };
  if (typeof model !== 'string' || !model) return null;
  return { model, stopReason: typeof stopReason === 'string' ? stopReason : null };
}

function formatWait(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 90) return `${Math.max(1, seconds)} s`;
  return `${Math.ceil(seconds / 60)} min`;
}

/** Resolves after `ms`, or rejects as soon as the caller aborts. */
function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** How long a rate-limited provider asked us to wait, or null when waiting would not help. */
function rateLimitDelay(error: LlmError): number | null {
  if (error.kind !== 'rate_limit' || !(error instanceof ProviderLlmError)) return null;
  // Out of quota is not a matter of seconds.
  if (error.code === 'insufficient_quota' || error.retryAfterMs === null) return null;
  return error.retryAfterMs + RATE_LIMIT_PADDING_MS;
}

/**
 * The wait before the next retry. Normally what the provider asked for; but a provider that is
 * still limited after the wait it named (some answer "retry in 1 s" for a request that needs much
 * longer) gets a floor that doubles, up to RATE_LIMIT_BACKOFF_CAP_MS, so retries do not hammer it.
 */
function nextWait(askedMs: number, lastWaitMs: number): number {
  return Math.max(askedMs, Math.min(lastWaitMs * 2, RATE_LIMIT_BACKOFF_CAP_MS));
}

interface RateLimited {
  candidate: Candidate;
  provider: LlmProvider;
  waitMs: number;
}

/** The rate-limited provider that frees up soonest, if that is within the remaining patience. */
function soonestRetry(limited: RateLimited[], remainingMs: number): RateLimited | null {
  let best: RateLimited | null = null;
  for (const entry of limited) {
    if (entry.waitMs <= remainingMs && (!best || entry.waitMs < best.waitMs)) best = entry;
  }
  return best;
}

/** The prompt this provider should get: the compact variant for providers that prefer one. */
function requestFor(provider: LlmProvider, req: LlmRequest): LlmRequest {
  if (!req.compact || !provider.prefersCompactPrompt) return req;
  return { ...req, system: req.compact.system, messages: req.compact.messages };
}

function fallbackSentence(failures: FailureNote[], winnerLabel: string): string | null {
  if (failures.length === 0) return null;
  return `${failures.map((f) => `${f.label} ${f.sentence}`).join('; ')}, so ${winnerLabel} answered`;
}

/* ------------------------------------------------------------------------------------------------
 * Chain
 * ---------------------------------------------------------------------------------------------- */

class FallbackChain implements LlmChain {
  private readonly makeProvider: MakeProvider;
  private readonly timeouts: ChainTimeouts;
  private readonly breaker: CircuitBreaker;
  private readonly patience: Readonly<Record<LlmPurpose, number>>;
  private readonly sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>;

  constructor(deps: LlmChainDeps) {
    this.makeProvider = deps.makeProvider ?? createDefaultMakeProvider();
    this.timeouts = { ...DEFAULT_CHAIN_TIMEOUTS, ...deps.timeouts };
    this.breaker = new CircuitBreaker(deps.now ?? Date.now);
    this.patience = { ...RATE_LIMIT_PATIENCE_MS, ...deps.rateLimitPatienceMs };
    this.sleep = deps.sleep ?? abortableSleep;
  }

  /**
   * Called when every candidate has failed. If one of them was only rate limited and frees up
   * within the remaining patience, waits for it and returns it for another attempt. Its earlier
   * failure note is dropped, so a successful retry is not reported as a fallback.
   */
  private async awaitRetry(
    limited: RateLimited[],
    purpose: LlmPurpose,
    waitedMs: number,
    notes: FailureNote[],
    signal: AbortSignal | undefined,
  ): Promise<RateLimited | null> {
    const next = soonestRetry(limited, this.patience[purpose] - waitedMs);
    if (!next) return null;
    logger.info({ provider: next.provider.id, waitMs: next.waitMs, purpose }, 'AI provider rate limited; waiting to retry');
    try {
      await this.sleep(next.waitMs, signal);
    } catch {
      throw cancelled(next.provider.id);
    }
    if (signal?.aborted) throw cancelled(next.provider.id);
    for (let i = notes.length - 1; i >= 0; i--) {
      if (notes[i]?.providerId === next.provider.id) notes.splice(i, 1);
    }
    return next;
  }

  /** Providers in the caller's order, each with the key (user's or server's) it would use. */
  private resolve(opts: Omit<ChainOptions, 'signal'>): Candidate[] {
    return normalizeOrder(opts.order).map((id) => {
      const credential = id === 'ollama' ? null : usableCredential(opts.userCredentials?.[id]);
      let provider: LlmProvider | null = null;
      try {
        provider = this.makeProvider(id, credential);
      } catch {
        logger.warn({ provider: id }, 'could not set up an AI provider');
      }
      const isLocal = provider ? provider.isLocal : id === 'ollama';
      return {
        id,
        provider,
        isLocal,
        keySource: isLocal ? null : credential ? 'user' : provider ? 'server' : null,
        // User keys get their own breaker: one person's bad key never blocks the server key.
        breakerKey: credential ? `${id}:user:${keyFingerprint(credential.apiKey)}` : `${id}:server`,
      };
    });
  }

  private async availability(provider: LlmProvider): ReturnType<LlmProvider['isAvailable']> {
    try {
      return await provider.isAvailable();
    } catch {
      return { ok: false, detail: null, state: 'unavailable' };
    }
  }

  /**
   * The next provider that may be tried now, or null to skip this candidate. Providers that are
   * not configured, disabled by privacy mode or unavailable are skipped silently; one that is
   * cooling down is noted so the user learns why a backup answered.
   */
  private async admit(
    candidate: Candidate,
    opts: Omit<ChainOptions, 'signal'>,
    notes: FailureNote[],
  ): Promise<LlmProvider | null> {
    const provider = candidate.provider;
    if (!provider) return null;
    if (opts.privacyMode === 'local_only' && !provider.isLocal) return null;
    if (!(await this.availability(provider)).ok) return null;
    if (!this.breaker.begin(candidate.breakerKey)) {
      notes.push({ providerId: provider.id, label: provider.label, ...PAUSED });
      return null;
    }
    return provider;
  }

  private recordFailure(candidate: Candidate, error: LlmError): void {
    // A declined request says nothing about the provider's health, and neither does "slow down,
    // retry in N seconds": opening the breaker on those would block the retry we are waiting for.
    if (error.kind === 'refusal' || rateLimitDelay(error) !== null) this.breaker.release(candidate.breakerKey);
    else this.breaker.failure(candidate.breakerKey, error.kind);
    logger.warn(
      {
        provider: candidate.id,
        kind: error.kind,
        keySource: candidate.keySource,
        status: error instanceof ProviderLlmError ? error.status : null,
        code: error instanceof ProviderLlmError ? error.code : null,
        retryAfterMs: error instanceof ProviderLlmError ? error.retryAfterMs : null,
      },
      'AI provider failed; trying the next one',
    );
  }

  private limits(provider: LlmProvider): { firstTokenMs: number; firstTextMs: number; idleMs: number; generateMs: number } {
    const t = this.timeouts;
    return provider.isLocal
      ? { firstTokenMs: t.localFirstTokenMs, firstTextMs: t.localFirstTextMs, idleMs: t.localIdleMs, generateMs: t.localGenerateMs }
      : { firstTokenMs: t.cloudFirstTokenMs, firstTextMs: t.cloudFirstTextMs, idleMs: t.cloudIdleMs, generateMs: t.cloudGenerateMs };
  }

  /** One provider's stream with the first-token / idle timeouts applied. Yields visible text only. */
  private async *runStream(
    provider: LlmProvider,
    req: LlmRequest,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<string, LlmStreamSummary | null> {
    const limits = this.limits(provider);
    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', forwardAbort, { once: true });

    const startedAt = Date.now();
    let iterator: AsyncIterator<LlmTextEvent> | null = null;
    let sawEvent = false;
    let sawText = false;
    try {
      iterator = provider.stream({ ...requestFor(provider, req), signal: controller.signal })[Symbol.asyncIterator]();
      for (;;) {
        let budget = limits.idleMs;
        if (!sawText) {
          const untilFirstText = limits.firstTextMs - (Date.now() - startedAt);
          budget = sawEvent ? untilFirstText : Math.min(limits.firstTokenMs, untilFirstText);
        }
        const waitingForStart = !sawText;
        const step: IteratorResult<LlmTextEvent, unknown> = await withDeadline(
          iterator.next(),
          budget,
          signal,
          () =>
            new ProviderLlmError(
              waitingForStart ? 'The AI provider did not start answering in time.' : 'The AI provider stopped responding mid-answer.',
              'timeout',
              provider.id,
            ),
          () => cancelled(provider.id),
        );
        if (step.done) return asSummary(step.value);
        sawEvent = true;
        if (step.value.text) {
          sawText = true;
          yield step.value.text;
        }
      }
    } finally {
      signal?.removeEventListener('abort', forwardAbort);
      // Cancels the upstream request on timeout, failure or when the consumer stops early.
      controller.abort();
      if (iterator?.return) void Promise.resolve(iterator.return()).catch(() => undefined);
    }
  }

  async *stream(req: LlmRequest, opts: ChainOptions): AsyncGenerator<ChainStreamEvent> {
    const signal = callerSignal(req, opts);
    const notes: FailureNote[] = [];
    const announced = new Set<FailureNote>();
    let candidates = this.resolve(opts);
    let waitedMs = 0;
    let lastWaitMs = 0;

    for (;;) {
      const limited: RateLimited[] = [];
      for (const candidate of candidates) {
        if (signal?.aborted) throw cancelled(candidate.id);
        const provider = await this.admit(candidate, opts, notes);
        if (!provider) continue;

        let text = '';
        let summary: LlmStreamSummary | null = null;
        let failure: LlmError | null = null;
        let settled = false;
        const run = this.runStream(provider, req, signal);
        try {
          // Tell the client about every provider skipped or failed since the last one that started.
          for (const note of notes) {
            if (announced.has(note)) continue;
            announced.add(note);
            yield { type: 'fallback', from: note.label, to: provider.label, reason: `${note.label} ${note.sentence}` };
          }
          yield { type: 'provider', providerId: provider.id, label: provider.label, model: provider.model };

          for (;;) {
            const step = await run.next();
            if (step.done) {
              summary = step.value;
              break;
            }
            text += step.value;
            yield { type: 'text', text: step.value };
          }
          if (!text.trim()) throw emptyAnswer(provider.id);
          this.breaker.success(candidate.breakerKey);
          settled = true;
        } catch (err) {
          const error = toLlmError(err, provider.id);
          if (error.kind === 'aborted' || signal?.aborted) {
            // The caller cancelled: never fall back, never blame the provider.
            this.breaker.release(candidate.breakerKey);
            settled = true;
            throw error.kind === 'aborted' ? error : cancelled(provider.id);
          }
          this.recordFailure(candidate, error);
          settled = true;
          failure = error;
        } finally {
          // Reached unsettled only when the consumer stopped iterating mid-answer.
          if (!settled) this.breaker.release(candidate.breakerKey);
          await run.return(null).catch(() => undefined);
        }

        if (failure) {
          const described = describeFailure(failure);
          notes.push({ providerId: provider.id, label: provider.label, short: described.short, sentence: described.sentence });
          if (text) {
            yield { type: 'reset', reason: `${provider.label} ${described.sentence} before it finished, so the answer is starting over.` };
          }
          const waitMs = text ? null : rateLimitDelay(failure);
          if (waitMs !== null) limited.push({ candidate, provider, waitMs: nextWait(waitMs, lastWaitMs) });
          continue;
        }

        const served = summary?.model ?? provider.model;
        const label = servedModelLabel(provider.id, provider.model, served);
        yield {
          type: 'done',
          providerId: provider.id,
          label,
          model: served,
          text,
          stopReason: summary?.stopReason ?? null,
          fallbackReason: fallbackSentence(notes, label),
        };
        return;
      }

      // Nothing answered. A provider that only asked us to slow down gets one more go after a short wait.
      const soonest = soonestRetry(limited, this.patience[req.purpose] - waitedMs);
      if (!soonest) break;
      yield { type: 'waiting', providerId: soonest.provider.id, label: soonest.provider.label, waitMs: soonest.waitMs };
      const retry = await this.awaitRetry(limited, req.purpose, waitedMs, notes, signal);
      if (!retry) break;
      waitedMs += retry.waitMs;
      lastWaitMs = retry.waitMs;
      candidates = [retry.candidate];
    }

    throw new AllProvidersFailedError(notes.map((n) => ({ providerId: n.providerId, label: n.label, reason: n.short })));
  }

  async generate(req: LlmRequest, opts: ChainOptions): Promise<LlmResult & { fallbackReason: string | null }> {
    const signal = callerSignal(req, opts);
    const notes: FailureNote[] = [];
    let candidates = this.resolve(opts);
    let waitedMs = 0;
    let lastWaitMs = 0;

    for (;;) {
      const limited: RateLimited[] = [];
      for (const candidate of candidates) {
        if (signal?.aborted) throw cancelled(candidate.id);
        const provider = await this.admit(candidate, opts, notes);
        if (!provider) continue;

        const controller = new AbortController();
        const forwardAbort = (): void => controller.abort();
        signal?.addEventListener('abort', forwardAbort, { once: true });
        try {
          const result = await withDeadline(
            provider.generate({ ...requestFor(provider, req), signal: controller.signal }),
            this.limits(provider).generateMs,
            signal,
            () => new ProviderLlmError('The AI provider did not answer in time.', 'timeout', provider.id),
            () => cancelled(provider.id),
          );
          if (!result.text.trim()) throw emptyAnswer(provider.id);
          this.breaker.success(candidate.breakerKey);
          return { ...result, fallbackReason: fallbackSentence(notes, result.label) };
        } catch (err) {
          const error = toLlmError(err, provider.id);
          if (error.kind === 'aborted' || signal?.aborted) {
            this.breaker.release(candidate.breakerKey);
            throw error.kind === 'aborted' ? error : cancelled(provider.id);
          }
          this.recordFailure(candidate, error);
          const described = describeFailure(error);
          notes.push({ providerId: provider.id, label: provider.label, short: described.short, sentence: described.sentence });
          const waitMs = rateLimitDelay(error);
          if (waitMs !== null) limited.push({ candidate, provider, waitMs: nextWait(waitMs, lastWaitMs) });
        } finally {
          signal?.removeEventListener('abort', forwardAbort);
          controller.abort();
        }
      }

      // Nothing answered: wait out a short rate limit before giving up (see RATE_LIMIT_PATIENCE_MS).
      const retry = await this.awaitRetry(limited, req.purpose, waitedMs, notes, signal);
      if (!retry) break;
      waitedMs += retry.waitMs;
      lastWaitMs = retry.waitMs;
      candidates = [retry.candidate];
    }

    throw new AllProvidersFailedError(notes.map((n) => ({ providerId: n.providerId, label: n.label, reason: n.short })));
  }

  async status(opts: Omit<ChainOptions, 'signal'>): Promise<ProviderStatusDTO[]> {
    // A local model this deployment cannot run (e.g. serverless hosting) is not an option the
    // user has, so it is left out instead of being listed as "not set up".
    const candidates = this.resolve(opts).filter((candidate) => !(candidate.isLocal && !candidate.provider));
    const rows = await Promise.all(candidates.map((candidate) => this.describe(candidate, opts)));

    // The first cloud provider that can answer is the primary (or, when none can right now, the
    // first one that is set up); the other cloud providers back it up.
    const cloud = rows.filter((row) => row.role !== 'local');
    const primary =
      cloud.find((row) => row.state === 'ready') ??
      cloud.find((row) => row.state === 'cooling_down' || row.state === 'unavailable');
    if (primary) primary.role = 'primary';

    rows.push({
      id: 'extractive',
      label: EXTRACTIVE_LABEL,
      model: EXTRACTIVE_LABEL,
      state: 'ready',
      detail: 'Always available: quotes the most relevant passages when no AI model can answer.',
      role: 'last_resort',
      keySource: null,
    });
    return rows;
  }

  private async describe(candidate: Candidate, opts: Omit<ChainOptions, 'signal'>): Promise<ProviderStatusDTO> {
    const { provider, id } = candidate;
    let state: ProviderState = 'ready';
    let detail: string | null = null;

    if (opts.privacyMode === 'local_only' && !candidate.isLocal) {
      state = 'disabled_by_privacy';
      detail = 'Off while local-only mode is on: document text is never sent to a cloud AI.';
    } else if (!provider) {
      state = 'not_configured';
      detail = 'No API key configured.';
    } else {
      const available = await this.availability(provider);
      const breaker = this.breaker.inspect(candidate.breakerKey);
      if (!available.ok) {
        state = available.state ?? 'unavailable';
        detail = available.detail;
      } else if (breaker.open) {
        state = 'cooling_down';
        detail =
          breaker.lastKind === 'auth'
            ? `The API key was rejected. Trying again in about ${formatWait(breaker.retryInMs)}.`
            : `Paused after repeated errors. Trying again in about ${formatWait(breaker.retryInMs)}.`;
      } else if (breaker.recentFailure && breaker.lastKind) {
        state = 'unavailable';
        detail = `The last request failed (${describeFailure(new LlmError('', breaker.lastKind, id)).short}).`;
      }
    }

    // Read label/model after the availability check: the local provider learns its model there.
    const model = provider?.model || serverModel(id);
    return {
      id,
      label: provider?.label ?? modelLabel(id, model),
      model,
      state,
      detail,
      role: candidate.isLocal ? 'local' : 'backup',
      keySource: candidate.keySource,
    };
  }

  async testCredential(
    providerId: CloudProviderId,
    credential: ProviderCredential | null,
  ): Promise<{ ok: boolean; message: string; model: string }> {
    const name = PROVIDER_LABELS[providerId];
    const own = usableCredential(credential);
    let model = own?.model || credential?.model?.trim() || serverModel(providerId);
    const controller = new AbortController();
    try {
      if (credential && !own) return { ok: false, message: 'Enter an API key to test.', model };
      const provider = this.makeProvider(providerId, own);
      if (!provider) return { ok: false, message: `No API key is configured for ${name} on this server.`, model };
      model = provider.model;
      await withDeadline(
        provider.generate({
          system: 'This is a connection test. Follow the instruction exactly.',
          messages: [{ role: 'user', content: 'Reply with the single word OK' }],
          // Room for models that think before they answer.
          maxTokens: 2000,
          purpose: 'title',
          signal: controller.signal,
        }),
        this.timeouts.cloudGenerateMs,
        undefined,
        () => new ProviderLlmError('The AI provider did not answer in time.', 'timeout', providerId),
        () => cancelled(providerId),
      );
      // A key that just worked should be used right away, even if its breaker was open.
      this.breaker.success(own ? `${providerId}:user:${keyFingerprint(own.apiKey)}` : `${providerId}:server`);
      return { ok: true, message: `Key works — ${model} replied.`, model };
    } catch (err) {
      // The model answered (by declining): the key and the model id are fine.
      if (err instanceof LlmError && err.kind === 'refusal') {
        return { ok: true, message: `Key works — ${model} replied.`, model };
      }
      return { ok: false, message: testFailureMessage(err, name, model), model };
    } finally {
      controller.abort();
    }
  }
}

/** Plain-language result of a failed key test. Built from the error kind only, never from provider text. */
function testFailureMessage(err: unknown, providerName: string, model: string): string {
  const error = err instanceof LlmError ? err : null;
  const code = err instanceof ProviderLlmError ? err.code : null;
  if (code === 'model_not_found') return `Model not found: ${model}`;
  if (code === 'insufficient_quota') return 'Rate limited: the key works but is out of quota.';
  if (code === 'permission_denied') return `This API key is not allowed to use ${model}.`;
  switch (error?.kind) {
    case 'auth':
      return 'Invalid API key.';
    case 'rate_limit':
      return 'Rate limited: the key works but is out of quota or sending too many requests. Try again in a minute.';
    case 'overloaded':
      return `${providerName} is overloaded right now, so the key could not be checked. Try again in a minute.`;
    case 'timeout':
      return `${providerName} took too long to respond. Try again.`;
    case 'network':
      return `Could not reach ${providerName}. Check the server's internet connection.`;
    case 'server':
      return `${providerName} had a server error, so the key could not be checked. Try again in a minute.`;
    case 'bad_request':
      return `${providerName} rejected the test request. Check that the model name "${model}" is correct.`;
    case 'not_configured':
      return `No API key is configured for ${providerName}.`;
    default:
      return `The key could not be checked because ${providerName} returned an unexpected error.`;
  }
}

export function createLlmChain(deps: LlmChainDeps = {}): LlmChain {
  return new FallbackChain(deps);
}

let singleton: LlmChain | null = null;

/** The process-wide chain: circuit-breaker state lives here and is shared by every request. */
export function getLlmChain(): LlmChain {
  singleton ??= createLlmChain();
  return singleton;
}
