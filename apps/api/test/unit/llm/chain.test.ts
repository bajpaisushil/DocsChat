import { describe, expect, it } from 'vitest';
import { BREAKER, createLlmChain, type MakeProvider } from '../../../src/llm/chain.js';
import {
  AllProvidersFailedError,
  LlmError,
  type ChainOptions,
  type LlmProviderId,
  type ProviderCredential,
} from '../../../src/llm/types.js';
import {
  collect,
  collectUntilError,
  doneEvent,
  fakeProvider,
  request,
  visibleText,
  type FakeProvider,
} from './helpers.js';

const STANDARD: ChainOptions = { privacyMode: 'standard' };
const FAST = {
  cloudFirstTokenMs: 40,
  localFirstTokenMs: 40,
  cloudFirstTextMs: 200,
  localFirstTextMs: 200,
  cloudIdleMs: 40,
  localIdleMs: 40,
  cloudGenerateMs: 40,
  localGenerateMs: 40,
};

type Registry = Partial<Record<LlmProviderId, FakeProvider>>;

/** A chain over fake providers. Records which credential each provider was built with. */
function setup(providers: Registry, extra: { timeouts?: typeof FAST } = {}) {
  const clock = { now: 1_000_000 };
  const built: Array<{ id: LlmProviderId; credential: ProviderCredential | null }> = [];
  const makeProvider: MakeProvider = (id, credential) => {
    built.push({ id, credential });
    return providers[id] ?? null;
  };
  const chain = createLlmChain({ makeProvider, now: () => clock.now, timeouts: extra.timeouts ?? FAST });
  return { chain, clock, built };
}

describe('chain ordering', () => {
  it('answers with the first provider in the default order and reports no fallback', async () => {
    const anthropic = fakeProvider('anthropic');
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(events.map((e) => e.type)).toEqual(['provider', 'text', 'text', 'done']);
    expect(events[0]).toEqual({ type: 'provider', providerId: 'anthropic', label: 'Claude Opus 5.5', model: 'claude-opus-5-5' });
    expect(doneEvent(events)).toMatchObject({
      providerId: 'anthropic',
      label: 'Claude Opus 5.5',
      model: 'claude-opus-5-5',
      text: 'Hello world',
      fallbackReason: null,
    });
    expect(openai.calls).toBe(0);
  });

  it("uses the user's order and ignores unknown or repeated ids", async () => {
    const anthropic = fakeProvider('anthropic');
    const ollama = fakeProvider('ollama');
    const { chain } = setup({ anthropic, ollama });
    const order = ['ollama', 'bogus', 'ollama', 'anthropic'] as LlmProviderId[];

    const events = await collect(chain.stream(request(), { ...STANDARD, order }));

    expect(doneEvent(events).providerId).toBe('ollama');
    expect(doneEvent(events).label).toBe('qwen2.5:3b (local)');
    expect(anthropic.calls).toBe(0);
  });

  it('never tries a provider that is left out of the order', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'server' }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai });

    const { error } = await collectUntilError(chain.stream(request(), { ...STANDARD, order: ['anthropic'] }));

    expect(error).toBeInstanceOf(AllProvidersFailedError);
    expect(openai.calls).toBe(0);
  });

  it('skips providers that are not configured without calling them a failure', async () => {
    const openai = fakeProvider('openai');
    const { chain } = setup({ openai });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(events.map((e) => e.type)).toEqual(['provider', 'text', 'text', 'done']);
    expect(doneEvent(events)).toMatchObject({ providerId: 'openai', fallbackReason: null });
  });

  it('skips providers that report they are unavailable', async () => {
    const ollama = fakeProvider('ollama');
    ollama.available = { ok: false, detail: 'not installed', state: 'not_configured' };
    const anthropic = fakeProvider('anthropic');
    const { chain } = setup({ ollama, anthropic });

    const events = await collect(chain.stream(request(), { ...STANDARD, order: ['ollama', 'anthropic'] }));

    expect(doneEvent(events)).toMatchObject({ providerId: 'anthropic', fallbackReason: null });
    expect(ollama.calls).toBe(0);
  });
});

describe('chain fallback', () => {
  it('falls back before any text with a human-readable reason', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'rate_limit' }]);
    const openai = fakeProvider('openai', [{ kind: 'ok', chunks: ['From ', 'OpenAI'] }]);
    const { chain } = setup({ anthropic, openai });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(events.map((e) => e.type)).toEqual(['provider', 'fallback', 'provider', 'text', 'text', 'done']);
    expect(events[1]).toEqual({
      type: 'fallback',
      from: 'Claude Opus 5.5',
      to: 'OpenAI gpt-6.2-sol',
      reason: 'Claude Opus 5.5 was rate limited',
    });
    expect(doneEvent(events)).toMatchObject({
      providerId: 'openai',
      text: 'From OpenAI',
      fallbackReason: 'Claude Opus 5.5 was rate limited, so OpenAI gpt-6.2-sol answered',
    });
  });

  it('resets and starts over when a provider fails mid-answer', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'overloaded', afterChunks: ['Half an ans'] }]);
    const openai = fakeProvider('openai', [{ kind: 'ok', chunks: ['Complete answer [1]'] }]);
    const { chain } = setup({ anthropic, openai });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(events.map((e) => e.type)).toEqual(['provider', 'text', 'reset', 'fallback', 'provider', 'text', 'done']);
    const reset = events.find((e) => e.type === 'reset');
    expect(reset).toMatchObject({ reason: expect.stringContaining('Claude Opus 5.5 was overloaded') as string });
    // A client never ends up with text stitched from two models.
    expect(visibleText(events)).toBe('Complete answer [1]');
    expect(doneEvent(events).text).toBe('Complete answer [1]');
  });

  it('does not emit reset when the failed provider had shown nothing', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'network' }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(events.some((e) => e.type === 'reset')).toBe(false);
  });

  it('treats an empty answer as a failure and moves on', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'ok', chunks: ['  ', '\n'] }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(doneEvent(events)).toMatchObject({
      providerId: 'openai',
      fallbackReason: 'Claude Opus 5.5 returned an empty answer, so OpenAI gpt-6.2-sol answered',
    });
  });

  it('walks the whole chain and lists every failure in the reason', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'auth' }]);
    const openai = fakeProvider('openai', [{ kind: 'fail', error: 'timeout' }]);
    const xai = fakeProvider('xai', [{ kind: 'fail', error: 'refusal' }]);
    const ollama = fakeProvider('ollama', [{ kind: 'ok', chunks: ['local answer'] }]);
    const { chain } = setup({ anthropic, openai, xai, ollama });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(doneEvent(events).fallbackReason).toBe(
      'Claude Opus 5.5 rejected the API key; OpenAI gpt-6.2-sol took too long to respond; ' +
        'Grok 4.7 declined to answer, so qwen2.5:3b (local) answered',
    );
    expect(events.filter((e) => e.type === 'fallback')).toHaveLength(3);
  });

  it('throws AllProvidersFailedError with one attempt per failed provider', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'rate_limit' }]);
    const openai = fakeProvider('openai', [{ kind: 'fail', error: 'server', afterChunks: ['partial'] }]);
    const { chain } = setup({ anthropic, openai });

    const { events, error } = await collectUntilError(chain.stream(request(), STANDARD));

    expect(error).toBeInstanceOf(AllProvidersFailedError);
    const failed = error as AllProvidersFailedError;
    expect(failed.attempts).toEqual([
      { providerId: 'anthropic', label: 'Claude Opus 5.5', reason: 'rate limited' },
      { providerId: 'openai', label: 'OpenAI gpt-6.2-sol', reason: 'server error' },
    ]);
    expect(failed.message).toBe('All AI providers failed: Claude Opus 5.5: rate limited; OpenAI gpt-6.2-sol: server error');
    // The partial text of the last provider is withdrawn before the error.
    expect(events.at(-1)?.type).toBe('reset');
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('reports "nothing configured" as an error with no attempts', async () => {
    const { chain } = setup({});

    const { error } = await collectUntilError(chain.stream(request(), STANDARD));

    expect(error).toBeInstanceOf(AllProvidersFailedError);
    expect((error as AllProvidersFailedError).attempts).toEqual([]);
    expect((error as AllProvidersFailedError).message).toBe('No AI provider is configured.');
  });

  it.each([
    ['not_configured', 'is not set up', 'not set up'],
    ['auth', 'rejected the API key', 'API key rejected'],
    ['rate_limit', 'was rate limited', 'rate limited'],
    ['overloaded', 'was overloaded', 'overloaded'],
    ['timeout', 'took too long to respond', 'timed out'],
    ['network', 'could not be reached', 'could not be reached'],
    ['refusal', 'declined to answer', 'declined to answer'],
    ['bad_request', 'rejected the request', 'request rejected'],
    ['server', 'had a server error', 'server error'],
    ['unknown', 'failed unexpectedly', 'unexpected error'],
  ] as const)('turns a %s failure into plain words', async (kind, sentence, short) => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: kind }]);
    const openai = fakeProvider('openai');
    const both = setup({ anthropic, openai });
    const events = await collect(both.chain.stream(request(), STANDARD));
    expect(doneEvent(events).fallbackReason).toBe(`Claude Opus 5.5 ${sentence}, so OpenAI gpt-6.2-sol answered`);

    const alone = setup({ anthropic: fakeProvider('anthropic', [{ kind: 'fail', error: kind }]) });
    const { error } = await collectUntilError(alone.chain.stream(request(), STANDARD));
    expect((error as AllProvidersFailedError).attempts[0]?.reason).toBe(short);
  });

  it('labels the answer with the model the server actually used', async () => {
    const anthropic = fakeProvider('anthropic', [
      { kind: 'ok', chunks: ['answer'], summary: { model: 'claude-opus-4-8', stopReason: 'end_turn' } },
    ]);
    const { chain } = setup({ anthropic });

    const done = doneEvent(await collect(chain.stream(request(), STANDARD)));

    expect(done).toMatchObject({ label: 'Claude Opus 4.8', model: 'claude-opus-4-8', stopReason: 'end_turn' });
  });

  it('passes the request through unchanged apart from the abort signal', async () => {
    const anthropic = fakeProvider('anthropic');
    const { chain } = setup({ anthropic });
    const req = request({ maxTokens: 1234, purpose: 'overview', jsonSchema: { name: 'x', schema: { type: 'object' } } });

    await collect(chain.stream(req, STANDARD));

    expect(anthropic.requests[0]).toMatchObject({ system: req.system, messages: req.messages, maxTokens: 1234, purpose: 'overview' });
    expect(anthropic.requests[0]?.jsonSchema).toEqual(req.jsonSchema);
    expect(anthropic.requests[0]?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('bring-your-own keys', () => {
  it("builds a provider with the user's credential and the others with the server key", async () => {
    const anthropic = fakeProvider('anthropic');
    const { chain, built } = setup({ anthropic, openai: fakeProvider('openai') });
    const userCredentials = { anthropic: { apiKey: ' sk-user-key ', model: ' claude-haiku-5-5 ' } };

    await collect(chain.stream(request(), { ...STANDARD, userCredentials, order: ['anthropic', 'openai'] }));

    expect(built).toEqual([
      { id: 'anthropic', credential: { apiKey: 'sk-user-key', model: 'claude-haiku-5-5' } },
      { id: 'openai', credential: null },
    ]);
  });

  it('ignores a credential without a key, so its model override does not apply', async () => {
    const { chain, built } = setup({ anthropic: fakeProvider('anthropic') });
    const userCredentials = { anthropic: { apiKey: '   ', model: 'claude-haiku-5-5' } };

    await collect(chain.stream(request(), { ...STANDARD, userCredentials, order: ['anthropic'] }));

    expect(built).toEqual([{ id: 'anthropic', credential: null }]);
  });

  it("keeps a user's failing key from tripping the server key's breaker", async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'auth' }, { kind: 'ok', chunks: ['fine'] }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai });
    const withUserKey: ChainOptions = { ...STANDARD, userCredentials: { anthropic: { apiKey: 'sk-bad' } } };

    // The user's key is rejected: that key (only) is paused for 10 minutes.
    await collect(chain.stream(request(), withUserKey));
    expect(anthropic.calls).toBe(1);
    const again = await collect(chain.stream(request(), withUserKey));
    expect(anthropic.calls).toBe(1);
    expect(doneEvent(again).fallbackReason).toBe(
      'Claude Opus 5.5 is paused after repeated errors, so OpenAI gpt-6.2-sol answered',
    );

    // Someone using the server key is unaffected, and so is a different user key.
    const serverKey = await collect(chain.stream(request(), STANDARD));
    expect(doneEvent(serverKey)).toMatchObject({ providerId: 'anthropic', fallbackReason: null });
    const otherUser = await collect(
      chain.stream(request(), { ...STANDARD, userCredentials: { anthropic: { apiKey: 'sk-other' } } }),
    );
    expect(doneEvent(otherUser).providerId).toBe('anthropic');
  });
});

describe('privacy mode', () => {
  const LOCAL_ONLY: ChainOptions = { privacyMode: 'local_only' };

  it('only ever calls local providers in local-only mode', async () => {
    const anthropic = fakeProvider('anthropic');
    const openai = fakeProvider('openai');
    const ollama = fakeProvider('ollama', [{ kind: 'ok', chunks: ['local'] }]);
    const { chain } = setup({ anthropic, openai, ollama });

    const events = await collect(chain.stream(request(), LOCAL_ONLY));
    const generated = await chain.generate(request(), LOCAL_ONLY);

    expect(doneEvent(events)).toMatchObject({ providerId: 'ollama', fallbackReason: null });
    expect(generated.providerId).toBe('ollama');
    expect(anthropic.calls + openai.calls).toBe(0);
  });

  it('fails with no attempts rather than using the cloud when the local model is missing', async () => {
    const anthropic = fakeProvider('anthropic');
    const ollama = fakeProvider('ollama');
    ollama.available = { ok: false, detail: 'not installed', state: 'not_configured' };
    const { chain } = setup({ anthropic, ollama });

    const { error } = await collectUntilError(chain.stream(request(), LOCAL_ONLY));

    expect(error).toBeInstanceOf(AllProvidersFailedError);
    expect((error as AllProvidersFailedError).attempts).toEqual([]);
    expect(anthropic.calls).toBe(0);
  });

  it('does not fall back to the cloud when the local model fails', async () => {
    const anthropic = fakeProvider('anthropic');
    const ollama = fakeProvider('ollama', [{ kind: 'fail', error: 'server' }]);
    const { chain } = setup({ anthropic, ollama });

    const { error } = await collectUntilError(chain.stream(request(), LOCAL_ONLY));

    expect((error as AllProvidersFailedError).attempts).toEqual([
      { providerId: 'ollama', label: 'qwen2.5:3b (local)', reason: 'server error' },
    ]);
    expect(anthropic.calls).toBe(0);
  });
});

describe('circuit breaker', () => {
  it('opens after 3 consecutive failures, for 60 seconds', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'server' }]);
    const openai = fakeProvider('openai');
    const { chain, clock } = setup({ anthropic, openai });

    for (let i = 0; i < BREAKER.failureThreshold; i += 1) await collect(chain.stream(request(), STANDARD));
    expect(anthropic.calls).toBe(3);

    const events = await collect(chain.stream(request(), STANDARD));
    expect(anthropic.calls).toBe(3);
    expect(events.map((e) => e.type)).toEqual(['fallback', 'provider', 'text', 'text', 'done']);
    expect(doneEvent(events).fallbackReason).toBe(
      'Claude Opus 5.5 is paused after repeated errors, so OpenAI gpt-6.2-sol answered',
    );

    clock.now += BREAKER.openMs - 1;
    await collect(chain.stream(request(), STANDARD));
    expect(anthropic.calls).toBe(3);
  });

  it('half-opens after the pause: a successful probe closes it', async () => {
    const fail = { kind: 'fail', error: 'server' } as const;
    const anthropic = fakeProvider('anthropic', [fail, fail, fail, { kind: 'ok', chunks: ['back'] }]);
    const openai = fakeProvider('openai');
    const { chain, clock } = setup({ anthropic, openai });
    for (let i = 0; i < 3; i += 1) await collect(chain.stream(request(), STANDARD));

    clock.now += BREAKER.openMs;
    const probe = await collect(chain.stream(request(), STANDARD));

    expect(doneEvent(probe)).toMatchObject({ providerId: 'anthropic', fallbackReason: null });
    // Closed again: failures are counted from zero.
    anthropic.behaviours = [fail];
    await collect(chain.stream(request(), STANDARD));
    await collect(chain.stream(request(), STANDARD));
    expect(anthropic.calls).toBe(6);
  });

  it('half-opens after the pause: a failed probe opens it again at once', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'server' }]);
    const openai = fakeProvider('openai');
    const { chain, clock } = setup({ anthropic, openai });
    for (let i = 0; i < 3; i += 1) await collect(chain.stream(request(), STANDARD));

    clock.now += BREAKER.openMs;
    await collect(chain.stream(request(), STANDARD)); // the probe, which fails
    expect(anthropic.calls).toBe(4);
    await collect(chain.stream(request(), STANDARD)); // open again: skipped
    expect(anthropic.calls).toBe(4);

    clock.now += BREAKER.openMs;
    await collect(chain.stream(request(), STANDARD));
    expect(anthropic.calls).toBe(5);
  });

  it('lets only one request probe a half-open provider at a time', async () => {
    const fail = { kind: 'fail', error: 'server' } as const;
    const anthropic = fakeProvider('anthropic', [fail, fail, fail, { kind: 'ok', chunks: ['slow'], delayMs: 25 }]);
    const openai = fakeProvider('openai');
    const { chain, clock } = setup({ anthropic, openai }, { timeouts: { ...FAST, cloudFirstTokenMs: 500 } });
    for (let i = 0; i < 3; i += 1) await collect(chain.stream(request(), STANDARD));

    clock.now += BREAKER.openMs;
    const [first, second] = await Promise.all([
      collect(chain.stream(request(), STANDARD)),
      collect(chain.stream(request(), STANDARD)),
    ]);

    expect(anthropic.calls).toBe(4);
    expect([doneEvent(first).providerId, doneEvent(second).providerId].sort()).toEqual(['anthropic', 'openai']);
  });

  it('opens for 10 minutes as soon as a key is rejected', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'auth' }, { kind: 'ok', chunks: ['ok'] }]);
    const openai = fakeProvider('openai');
    const { chain, clock } = setup({ anthropic, openai });

    await collect(chain.stream(request(), STANDARD));
    clock.now += BREAKER.openMs + 1;
    await collect(chain.stream(request(), STANDARD));
    expect(anthropic.calls).toBe(1);

    clock.now += BREAKER.authOpenMs;
    const events = await collect(chain.stream(request(), STANDARD));
    expect(anthropic.calls).toBe(2);
    expect(doneEvent(events).providerId).toBe('anthropic');
  });

  it('counts only consecutive failures: a success starts the count again', async () => {
    const fail = { kind: 'fail', error: 'overloaded' } as const;
    const ok = { kind: 'ok', chunks: ['ok'] } as const;
    const anthropic = fakeProvider('anthropic', [fail, fail, { ...ok, chunks: ['ok'] }, fail, fail, { ...ok, chunks: ['ok'] }]);
    const { chain } = setup({ anthropic, openai: fakeProvider('openai') });

    for (let i = 0; i < 6; i += 1) await collect(chain.stream(request(), STANDARD));

    expect(anthropic.calls).toBe(6);
  });

  it('does not count a declined request against the provider', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'refusal' }]);
    const { chain } = setup({ anthropic, openai: fakeProvider('openai') });

    for (let i = 0; i < 5; i += 1) await collect(chain.stream(request(), STANDARD));

    expect(anthropic.calls).toBe(5);
  });

  it('shares breaker state between stream() and generate()', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'server' }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai });

    await chain.generate(request(), STANDARD);
    await chain.generate(request(), STANDARD);
    await collect(chain.stream(request(), STANDARD));
    const result = await chain.generate(request(), STANDARD);

    expect(anthropic.calls).toBe(3);
    expect(result.fallbackReason).toBe('Claude Opus 5.5 is paused after repeated errors, so OpenAI gpt-6.2-sol answered');
  });
});

describe('timeouts', () => {
  it('falls back when a provider shows no sign of life before the first-token timeout', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'hang' }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(doneEvent(events)).toMatchObject({
      providerId: 'openai',
      fallbackReason: 'Claude Opus 5.5 took too long to respond, so OpenAI gpt-6.2-sol answered',
    });
    // The abandoned request was cancelled upstream.
    expect(anthropic.aborts).toBe(1);
  });

  it('resets and falls back when a provider goes silent mid-answer (idle timeout)', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'hang', afterChunks: ['Started '] }]);
    const openai = fakeProvider('openai', [{ kind: 'ok', chunks: ['Whole answer'] }]);
    const { chain } = setup({ anthropic, openai });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(events.map((e) => e.type)).toEqual(['provider', 'text', 'reset', 'fallback', 'provider', 'text', 'done']);
    expect(visibleText(events)).toBe('Whole answer');
    expect(anthropic.aborts).toBe(1);
  });

  it('gives a provider that is alive but still thinking longer than the first-token timeout', async () => {
    // One keep-alive, then 90 ms of "thinking": longer than first-token (40 ms), within the cap (200 ms).
    const anthropic = fakeProvider('anthropic', [{ kind: 'ok', chunks: ['thought-out answer'], keepAlives: 1, delayMs: 90 }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(doneEvent(events)).toMatchObject({ providerId: 'anthropic', fallbackReason: null });
    // Keep-alives are never forwarded as text.
    expect(events.filter((e) => e.type === 'text')).toEqual([{ type: 'text', text: 'thought-out answer' }]);
  });

  it('still gives up on a provider that stays alive but never produces text', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'hang', keepAlives: 2 }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai }, { timeouts: { ...FAST, cloudFirstTextMs: 80 } });

    const started = Date.now();
    const events = await collect(chain.stream(request(), STANDARD));

    expect(doneEvent(events).providerId).toBe('openai');
    expect(Date.now() - started).toBeGreaterThanOrEqual(70);
  });

  it('uses the local timeouts for local providers', async () => {
    const ollama = fakeProvider('ollama', [{ kind: 'ok', chunks: ['slow local answer'], delayMs: 80 }]);
    const { chain } = setup({ ollama }, { timeouts: { ...FAST, localFirstTokenMs: 400 } });

    const events = await collect(chain.stream(request(), STANDARD));

    expect(doneEvent(events).providerId).toBe('ollama');
  });

  it('applies a per-attempt timeout to generate()', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'hang' }]);
    const openai = fakeProvider('openai', [{ kind: 'ok', chunks: ['rewritten question'] }]);
    const { chain } = setup({ anthropic, openai });

    const result = await chain.generate(request({ purpose: 'rewrite' }), STANDARD);

    expect(result).toMatchObject({
      providerId: 'openai',
      text: 'rewritten question',
      fallbackReason: 'Claude Opus 5.5 took too long to respond, so OpenAI gpt-6.2-sol answered',
    });
    expect(anthropic.aborts).toBe(1);
  });
});

describe('cancellation', () => {
  it('never falls back when the caller aborts mid-answer', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'hang', afterChunks: ['Partial '] }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai }, { timeouts: { ...FAST, cloudIdleMs: 5_000 } });
    const controller = new AbortController();

    const events: string[] = [];
    let error: unknown = null;
    try {
      for await (const event of chain.stream(request(), { ...STANDARD, signal: controller.signal })) {
        events.push(event.type);
        if (event.type === 'text') controller.abort();
      }
    } catch (err) {
      error = err;
    }

    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).kind).toBe('aborted');
    expect(events).toEqual(['provider', 'text']);
    expect(openai.calls).toBe(0);
    expect(anthropic.aborts).toBe(1);
  });

  it('does not start any provider when the signal is already aborted', async () => {
    const anthropic = fakeProvider('anthropic');
    const { chain } = setup({ anthropic });

    const { error } = await collectUntilError(chain.stream(request(), { ...STANDARD, signal: AbortSignal.abort() }));

    expect((error as LlmError).kind).toBe('aborted');
    expect(anthropic.calls).toBe(0);
    await expect(chain.generate(request(), { ...STANDARD, signal: AbortSignal.abort() })).rejects.toMatchObject({
      kind: 'aborted',
    });
  });

  it('honours the signal on the request as well as the one in the options', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'hang' }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai }, { timeouts: { ...FAST, cloudGenerateMs: 5_000 } });
    const controller = new AbortController();

    const pending = chain.generate(request({ signal: controller.signal }), STANDARD);
    setTimeout(() => controller.abort(), 10);

    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    expect(openai.calls).toBe(0);
  });

  it('does not count a cancelled request as a provider failure', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'aborted' }]);
    const openai = fakeProvider('openai');
    const { chain } = setup({ anthropic, openai });

    for (let i = 0; i < 4; i += 1) {
      const { error } = await collectUntilError(chain.stream(request(), STANDARD));
      expect((error as LlmError).kind).toBe('aborted');
    }

    expect(anthropic.calls).toBe(4);
    expect(openai.calls).toBe(0);
  });

  it('cancels the upstream request when the consumer stops reading', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'hang', afterChunks: ['one ', 'two '] }]);
    const { chain } = setup({ anthropic }, { timeouts: { ...FAST, cloudIdleMs: 5_000 } });

    for await (const event of chain.stream(request(), STANDARD)) {
      if (event.type === 'text') break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(anthropic.requests[0]?.signal?.aborted).toBe(true);
  });
});

describe('generate()', () => {
  it('returns the first provider result with no fallback reason', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'ok', chunks: ['{"a":1}'] }]);
    const { chain } = setup({ anthropic });

    const result = await chain.generate(request({ purpose: 'overview' }), STANDARD);

    expect(result).toEqual({
      providerId: 'anthropic',
      label: 'Claude Opus 5.5',
      model: 'claude-opus-5-5',
      text: '{"a":1}',
      stopReason: 'end_turn',
      fallbackReason: null,
    });
  });

  it('falls back on failure and on an empty result', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'rate_limit' }]);
    const openai = fakeProvider('openai', [{ kind: 'ok', chunks: [''] }]);
    const xai = fakeProvider('xai', [{ kind: 'ok', chunks: ['title'] }]);
    const { chain } = setup({ anthropic, openai, xai });

    const result = await chain.generate(request({ purpose: 'title' }), STANDARD);

    expect(result.providerId).toBe('xai');
    expect(result.fallbackReason).toBe(
      'Claude Opus 5.5 was rate limited; OpenAI gpt-6.2-sol returned an empty answer, so Grok 4.7 answered',
    );
  });

  it('throws AllProvidersFailedError when every provider fails', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'network' }]);
    const { chain } = setup({ anthropic });

    await expect(chain.generate(request(), STANDARD)).rejects.toBeInstanceOf(AllProvidersFailedError);
  });
});

describe('status()', () => {
  it('describes every provider in order plus the extractive last resort', async () => {
    const anthropic = fakeProvider('anthropic');
    const ollama = fakeProvider('ollama');
    ollama.available = { ok: false, detail: 'qwen2.5:3b is not installed yet.', state: 'not_configured' };
    const { chain } = setup({ anthropic, ollama });

    const status = await chain.status(STANDARD);

    expect(status).toEqual([
      { id: 'anthropic', label: 'Claude Opus 5.5', model: 'claude-opus-5-5', state: 'ready', detail: null, role: 'primary', keySource: 'server' },
      { id: 'openai', label: 'OpenAI gpt-6.2-sol', model: 'gpt-6.2-sol', state: 'not_configured', detail: 'No API key configured.', role: 'backup', keySource: null },
      { id: 'xai', label: 'Grok 4.7', model: 'grok-4.7', state: 'not_configured', detail: 'No API key configured.', role: 'backup', keySource: null },
      { id: 'groq', label: 'gpt-oss-120b (Groq)', model: 'openai/gpt-oss-120b', state: 'not_configured', detail: 'No API key configured.', role: 'backup', keySource: null },
      { id: 'ollama', label: 'qwen2.5:3b (local)', model: 'qwen2.5:3b', state: 'not_configured', detail: 'qwen2.5:3b is not installed yet.', role: 'local', keySource: null },
      expect.objectContaining({ id: 'extractive', label: 'Passages only', model: 'Passages only', state: 'ready', role: 'last_resort', keySource: null }),
    ]);
  });

  it('leaves the local model out entirely on a deployment that cannot run one', async () => {
    // makeProvider returns null for Ollama when local models are disabled (e.g. serverless hosting).
    const { chain } = setup({ anthropic: fakeProvider('anthropic') });

    const status = await chain.status(STANDARD);

    expect(status.map((row) => row.id)).toEqual(['anthropic', 'openai', 'xai', 'groq', 'extractive']);
    expect(status.some((row) => row.role === 'local')).toBe(false);
    // Also when the user is in local-only mode: nothing local is promised.
    const localOnly = await chain.status({ privacyMode: 'local_only' });
    expect(localOnly.map((row) => row.id)).toEqual(['anthropic', 'openai', 'xai', 'groq', 'extractive']);
    expect(localOnly.slice(0, 4).every((row) => row.state === 'disabled_by_privacy')).toBe(true);
  });

  it("reports whose key each provider uses and follows the user's order", async () => {
    const { chain } = setup({ anthropic: fakeProvider('anthropic'), openai: fakeProvider('openai') });

    const status = await chain.status({
      privacyMode: 'standard',
      order: ['openai', 'anthropic'],
      userCredentials: { openai: { apiKey: 'sk-user' } },
    });

    expect(status.map((s) => [s.id, s.role, s.keySource])).toEqual([
      ['openai', 'primary', 'user'],
      ['anthropic', 'backup', 'server'],
      ['extractive', 'last_resort', null],
    ]);
  });

  it('marks cloud providers as disabled in local-only mode', async () => {
    const { chain } = setup({ anthropic: fakeProvider('anthropic'), ollama: fakeProvider('ollama') });

    const status = await chain.status({ privacyMode: 'local_only' });

    expect(status.map((s) => [s.id, s.state, s.role])).toEqual([
      ['anthropic', 'disabled_by_privacy', 'backup'],
      ['openai', 'disabled_by_privacy', 'backup'],
      ['xai', 'disabled_by_privacy', 'backup'],
      ['groq', 'disabled_by_privacy', 'backup'],
      ['ollama', 'ready', 'local'],
      ['extractive', 'ready', 'last_resort'],
    ]);
  });

  it('shows a failing provider as unavailable, then cooling down, and promotes the next one', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'rate_limit' }]);
    const openai = fakeProvider('openai');
    const { chain, clock } = setup({ anthropic, openai });

    await collect(chain.stream(request(), STANDARD));
    let status = await chain.status(STANDARD);
    expect(status[0]).toMatchObject({ id: 'anthropic', state: 'unavailable', detail: 'The last request failed (rate limited).', role: 'backup' });
    expect(status[1]).toMatchObject({ id: 'openai', state: 'ready', role: 'primary' });

    await collect(chain.stream(request(), STANDARD));
    await collect(chain.stream(request(), STANDARD));
    status = await chain.status(STANDARD);
    expect(status[0]).toMatchObject({
      id: 'anthropic',
      state: 'cooling_down',
      detail: 'Paused after repeated errors. Trying again in about 60 s.',
    });

    // Long after the last failure the provider reads as ready again.
    clock.now += BREAKER.recentFailureMs + 1;
    status = await chain.status(STANDARD);
    expect(status[0]).toMatchObject({ id: 'anthropic', state: 'ready', detail: null, role: 'primary' });
  });

  it('explains a rejected key while its breaker is open', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'auth' }]);
    const { chain } = setup({ anthropic, openai: fakeProvider('openai') });

    await collect(chain.stream(request(), STANDARD));
    const status = await chain.status(STANDARD);

    expect(status[0]).toMatchObject({
      state: 'cooling_down',
      detail: 'The API key was rejected. Trying again in about 10 min.',
    });
  });

  it('passes on why a provider is unavailable', async () => {
    const ollama = fakeProvider('ollama');
    ollama.available = { ok: false, detail: 'The local model server is not running.', state: 'unavailable' };
    const { chain } = setup({ ollama });

    const status = await chain.status({ privacyMode: 'standard', order: ['ollama'] });

    expect(status[0]).toMatchObject({ id: 'ollama', state: 'unavailable', detail: 'The local model server is not running.' });
  });
});

describe('testCredential()', () => {
  it('makes one tiny request with room for thinking and reports success', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'ok', chunks: ['OK'] }], { model: 'claude-sonnet-5-5' });
    const { chain, built } = setup({ anthropic });

    const result = await chain.testCredential('anthropic', { apiKey: 'sk-user', model: 'claude-sonnet-5-5' });

    expect(result).toEqual({ ok: true, message: 'Key works — claude-sonnet-5-5 replied.', model: 'claude-sonnet-5-5' });
    expect(built).toEqual([{ id: 'anthropic', credential: { apiKey: 'sk-user', model: 'claude-sonnet-5-5' } }]);
    expect(anthropic.requests[0]).toMatchObject({
      messages: [{ role: 'user', content: 'Reply with the single word OK' }],
      maxTokens: 2000,
    });
  });

  it.each([
    ['auth', 'Invalid API key.'],
    ['rate_limit', 'Rate limited: the key works but is out of quota or sending too many requests. Try again in a minute.'],
    ['network', "Could not reach OpenAI. Check the server's internet connection."],
    ['timeout', 'OpenAI took too long to respond. Try again.'],
    ['overloaded', 'OpenAI is overloaded right now, so the key could not be checked. Try again in a minute.'],
    ['bad_request', 'OpenAI rejected the test request. Check that the model name "gpt-6.2-sol" is correct.'],
  ] as const)('explains a %s failure in plain language', async (kind, message) => {
    const { chain } = setup({ openai: fakeProvider('openai', [{ kind: 'fail', error: kind }]) });

    const result = await chain.testCredential('openai', { apiKey: 'sk-bad' });

    expect(result).toEqual({ ok: false, message, model: 'gpt-6.2-sol' });
  });

  it('times out instead of hanging', async () => {
    const { chain } = setup({ xai: fakeProvider('xai', [{ kind: 'hang' }]) });

    const result = await chain.testCredential('xai', { apiKey: 'xai-slow' });

    expect(result).toEqual({ ok: false, message: 'xAI (Grok) took too long to respond. Try again.', model: 'grok-4.7' });
  });

  it('tests the server key when no credential is given, and says so when there is none', async () => {
    const { chain, built } = setup({ anthropic: fakeProvider('anthropic', [{ kind: 'ok', chunks: ['OK'] }]) });

    expect(await chain.testCredential('anthropic', null)).toMatchObject({ ok: true, model: 'claude-opus-5-5' });
    expect(built.at(-1)).toEqual({ id: 'anthropic', credential: null });
    expect(await chain.testCredential('openai', null)).toEqual({
      ok: false,
      message: 'No API key is configured for OpenAI on this server.',
      model: 'gpt-6.2-sol',
    });
  });

  it('rejects a blank key without calling the provider', async () => {
    const anthropic = fakeProvider('anthropic');
    const { chain } = setup({ anthropic });

    const result = await chain.testCredential('anthropic', { apiKey: '  ', model: 'claude-haiku-5-5' });

    expect(result).toEqual({ ok: false, message: 'Enter an API key to test.', model: 'claude-haiku-5-5' });
    expect(anthropic.calls).toBe(0);
  });

  it('never throws, even when the provider cannot be built', async () => {
    const chain = createLlmChain({
      makeProvider: () => {
        throw new Error('boom');
      },
    });

    const result = await chain.testCredential('anthropic', { apiKey: 'sk-x' });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('could not be checked');
  });

  it('puts a key that just passed the test straight back into use', async () => {
    const anthropic = fakeProvider('anthropic', [{ kind: 'fail', error: 'auth' }, { kind: 'ok', chunks: ['OK'] }]);
    const { chain } = setup({ anthropic, openai: fakeProvider('openai') });

    await collect(chain.stream(request(), STANDARD)); // key rejected: paused for 10 minutes
    await chain.testCredential('anthropic', null); // the operator fixed it and tested again
    const events = await collect(chain.stream(request(), STANDARD));

    expect(doneEvent(events).providerId).toBe('anthropic');
  });
});
