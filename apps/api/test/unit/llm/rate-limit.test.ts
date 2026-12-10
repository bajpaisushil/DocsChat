import { describe, expect, it } from 'vitest';
import { RATE_LIMIT_PATIENCE_MS, createLlmChain, type MakeProvider } from '../../../src/llm/chain.js';
import { parseRetryAfter, retryAfterFromError } from '../../../src/llm/errors.js';
import { AllProvidersFailedError, LlmError, type ChainOptions, type LlmProviderId } from '../../../src/llm/types.js';
import {
  collect,
  collectUntilError,
  doneEvent,
  fakeProvider,
  request,
  visibleText,
  type Behaviour,
  type FakeProvider,
} from './helpers.js';

const STANDARD: ChainOptions = { privacyMode: 'standard' };
const OK: Behaviour = { kind: 'ok', chunks: ['The notice period is 30 days [1].'] };

type Registry = Partial<Record<LlmProviderId, FakeProvider>>;

/** A chain over fake providers whose sleeps are recorded instead of waited. */
function setup(providers: Registry) {
  const sleeps: number[] = [];
  const makeProvider: MakeProvider = (id) => providers[id] ?? null;
  const chain = createLlmChain({
    makeProvider,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  return { chain, sleeps };
}

describe('waiting out a rate limit', () => {
  it('waits for the only provider and retries it instead of giving up', async () => {
    const groq = fakeProvider('groq', [{ kind: 'fail', error: 'rate_limit', retryAfterMs: 12_000 }, OK]);
    const { chain, sleeps } = setup({ groq });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(events.map((e) => e.type)).toEqual(['provider', 'waiting', 'provider', 'text', 'done']);
    expect(events[1]).toEqual({ type: 'waiting', providerId: 'groq', label: 'gpt-oss-120b (Groq)', waitMs: 12_400 });
    expect(sleeps).toEqual([12_400]);
    expect(groq.calls).toBe(2);
    expect(visibleText(events)).toBe('The notice period is 30 days [1].');
    // A successful retry is not a fallback: nothing else answered.
    expect(doneEvent(events).fallbackReason).toBeNull();
  });

  it('falls back straight away when another provider can answer', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'rate_limit', retryAfterMs: 2_000 }]);
    const groq = fakeProvider('groq', [OK]);
    const { chain, sleeps } = setup({ anthropic, groq });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(sleeps).toEqual([]);
    expect(events.some((e) => e.type === 'waiting')).toBe(false);
    expect(doneEvent(events)).toMatchObject({ providerId: 'groq' });
    expect(doneEvent(events).fallbackReason).toContain('Claude Opus 5.5 was rate limited');
  });

  it('keeps the other failures in the explanation when the retry answers', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'auth' }]);
    const groq = fakeProvider('groq', [{ kind: 'fail', error: 'rate_limit', retryAfterMs: 1_000 }, OK]);
    const { chain } = setup({ anthropic, groq });

    const events = await collect(chain.stream(request(), STANDARD));

    const done = doneEvent(events);
    expect(done.providerId).toBe('groq');
    expect(done.fallbackReason).toBe('Claude Opus 5.5 rejected the API key, so gpt-oss-120b (Groq) answered');
    // The fallback from Claude is announced once, not again on the retry.
    expect(events.filter((e) => e.type === 'fallback')).toHaveLength(1);
  });

  it('gives up when the wait is longer than the patience for an answer', async () => {
    const groq = fakeProvider('groq', [{ kind: 'fail', error: 'rate_limit', retryAfterMs: RATE_LIMIT_PATIENCE_MS.answer + 1 }]);
    const { chain, sleeps } = setup({ groq });

    const { events, error } = await collectUntilError(chain.stream(request(), STANDARD));

    expect(error).toBeInstanceOf(AllProvidersFailedError);
    expect(sleeps).toEqual([]);
    expect(events.some((e) => e.type === 'waiting')).toBe(false);
    expect(groq.calls).toBe(1);
  });

  it('counts every wait against the same patience', async () => {
    const groq = fakeProvider('groq', [{ kind: 'fail', error: 'rate_limit', retryAfterMs: 35_000 }]);
    const { chain, sleeps } = setup({ groq });

    const { error } = await collectUntilError(chain.stream(request(), STANDARD));

    // 35.4 s fits in a minute once; a second wait of the same length would not.
    expect(sleeps).toEqual([35_400]);
    expect(groq.calls).toBe(2);
    expect(error).toBeInstanceOf(AllProvidersFailedError);
  });

  it('backs off when the provider is still limited after the time it asked for', async () => {
    const groq = fakeProvider('groq', [{ kind: 'fail', error: 'rate_limit', retryAfterMs: 1_000 }]);
    const { chain, sleeps } = setup({ groq });

    const { error } = await collectUntilError(chain.stream(request(), STANDARD));

    // The floor doubles up to 10 s: 1.4 + 2.8 + 5.6 + 5 x 10 = 59.8 s; one more would pass the minute.
    expect(sleeps).toEqual([1_400, 2_800, 5_600, 10_000, 10_000, 10_000, 10_000, 10_000]);
    expect(groq.calls).toBe(9);
    expect(error).toBeInstanceOf(AllProvidersFailedError);
  });

  it('trusts a provider that names a long enough wait', async () => {
    const groq = fakeProvider('groq', [
      { kind: 'fail', error: 'rate_limit', retryAfterMs: 12_000 },
      { kind: 'fail', error: 'rate_limit', retryAfterMs: 15_000 },
      OK,
    ]);
    const { chain, sleeps } = setup({ groq });

    const events = await collect(chain.stream(request(), STANDARD));

    // No doubling to 24.8 s: the provider said 15 s and that is past the backoff floor.
    expect(sleeps).toEqual([12_400, 15_400]);
    expect(doneEvent(events).providerId).toBe('groq');
  });

  it('does not open the circuit breaker for "slow down, retry in N seconds"', async () => {
    const tooLong = RATE_LIMIT_PATIENCE_MS.answer + 60_000;
    const groq = fakeProvider('groq', [{ kind: 'fail', error: 'rate_limit', retryAfterMs: tooLong }]);
    const { chain } = setup({ groq });

    for (let i = 0; i < 5; i++) await collectUntilError(chain.stream(request(), STANDARD));

    // Every question still reaches the provider: a rate limit says nothing about its health.
    expect(groq.calls).toBe(5);
    const status = await chain.status(STANDARD);
    expect(status.find((s) => s.id === 'groq')?.state).not.toBe('cooling_down');
  });

  it('does not wait when the provider gave no retry time or is out of quota', async () => {
    const groq = fakeProvider('groq', [{ kind: 'fail', error: 'rate_limit' }]);
    const { chain, sleeps } = setup({ groq });

    const { error } = await collectUntilError(chain.stream(request(), STANDARD));

    expect(error).toBeInstanceOf(AllProvidersFailedError);
    expect(sleeps).toEqual([]);
  });

  it('never waits for a query rewrite or a title', async () => {
    for (const purpose of ['rewrite', 'title'] as const) {
      const groq = fakeProvider('groq', [{ kind: 'fail', error: 'rate_limit', retryAfterMs: 500 }, OK]);
      const { chain, sleeps } = setup({ groq });
      await expect(chain.generate(request({ purpose }), STANDARD)).rejects.toBeInstanceOf(AllProvidersFailedError);
      expect(sleeps).toEqual([]);
    }
  });

  it('waits in generate() too (document overviews)', async () => {
    const groq = fakeProvider('groq', [{ kind: 'fail', error: 'rate_limit', retryAfterMs: 5_000 }, OK]);
    const { chain, sleeps } = setup({ groq });

    const result = await chain.generate(request({ purpose: 'overview' }), STANDARD);

    expect(result.text).toBe('The notice period is 30 days [1].');
    expect(result.fallbackReason).toBeNull();
    expect(sleeps).toEqual([5_400]);
  });

  it('stops waiting as soon as the caller cancels', async () => {
    const groq = fakeProvider('groq', [{ kind: 'fail', error: 'rate_limit', retryAfterMs: 20_000 }, OK]);
    const controller = new AbortController();
    const chain = createLlmChain({ makeProvider: (id) => (id === 'groq' ? groq : null) });

    const pending = collectUntilError(chain.stream(request(), { ...STANDARD, signal: controller.signal }));
    setTimeout(() => controller.abort(), 20);
    const { error } = await pending;

    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).kind).toBe('aborted');
    expect(groq.calls).toBe(1);
  });
});

describe('compact prompt variant', () => {
  const compact = { system: 'short system', messages: [{ role: 'user' as const, content: 'short prompt' }] };

  it('goes only to providers that prefer a compact prompt', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'overloaded' }]);
    const groq = fakeProvider('groq', [OK], { prefersCompactPrompt: true });
    const { chain } = setup({ anthropic, groq });

    await collect(chain.stream(request({ compact }), STANDARD));

    expect(anthropic.requests[0]?.messages[0]?.content).toBe('What is the notice period?');
    expect(groq.requests[0]?.system).toBe('short system');
    expect(groq.requests[0]?.messages).toEqual(compact.messages);
    // The output budget and purpose are untouched.
    expect(groq.requests[0]).toMatchObject({ maxTokens: 500, purpose: 'answer' });
  });

  it('leaves the request alone when the caller supplied no compact variant', async () => {
    const groq = fakeProvider('groq', [OK], { prefersCompactPrompt: true });
    const { chain } = setup({ groq });

    await chain.generate(request(), STANDARD);

    expect(groq.requests[0]?.system).toBe('Answer from the sources only.');
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds, fractional seconds and HTTP dates', () => {
    expect(parseRetryAfter('12')).toBe(12_000);
    expect(parseRetryAfter(' 7.5 ')).toBe(7_500);
    const now = Date.parse('2026-12-10T10:00:00Z');
    expect(parseRetryAfter('Thu, 10 Dec 2026 10:00:30 GMT', now)).toBe(30_000);
    // A date in the past means "now".
    expect(parseRetryAfter('Thu, 10 Dec 2026 09:59:00 GMT', now)).toBe(0);
  });

  it('returns null for a missing or unreadable header', () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('')).toBeNull();
    expect(parseRetryAfter('soon')).toBeNull();
  });

  it('reads the header from an SDK-style error', () => {
    expect(retryAfterFromError({ headers: new Headers({ 'retry-after': '3' }) })).toBe(3_000);
    expect(retryAfterFromError({ headers: new Headers() })).toBeNull();
    expect(retryAfterFromError(new Error('no headers'))).toBeNull();
  });
});
