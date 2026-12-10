import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  InternalServerError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
} from 'openai';
import { describe, expect, it } from 'vitest';
import { ProviderLlmError } from '../../../src/llm/errors.js';
import { buildResponsesParams, createOpenAICompatibleProvider, mapOpenAIError } from '../../../src/llm/openai-compatible.js';
import { LlmError } from '../../../src/llm/types.js';
import { drain, failure, request } from './helpers.js';
import { fakeFetch, hangingSseResponse, jsonResponse, sseResponse, type SseEvent } from './sse.js';

const API_KEY = 'sk-test-abcdefghijklmnop';

function responseObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'resp_1',
    object: 'response',
    created_at: 1,
    status: 'completed',
    model: 'gpt-6.2-sol-2026-10-01',
    error: null,
    incomplete_details: null,
    output: [
      { type: 'reasoning', id: 'rs_1', summary: [] },
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'The fee is $5,000 [2].', annotations: [] }],
      },
    ],
    ...overrides,
  };
}

let sequence = 0;
const event = (type: string, data: Record<string, unknown>): SseEvent => ({
  event: type,
  data: { type, sequence_number: (sequence += 1), ...data },
});
const textDelta = (delta: string): SseEvent =>
  event('response.output_text.delta', { item_id: 'msg_1', output_index: 1, content_index: 0, delta, logprobs: [] });

function answerEvents(chunks: string[], final: SseEvent = event('response.completed', { response: responseObject() })): SseEvent[] {
  return [
    event('response.created', { response: responseObject({ status: 'in_progress', output: [] }) }),
    event('response.in_progress', { response: responseObject({ status: 'in_progress', output: [] }) }),
    ...chunks.map(textDelta),
    final,
  ];
}

function provider(id: 'openai' | 'xai', fetch: typeof globalThis.fetch, model = id === 'openai' ? 'gpt-6.2-sol' : 'grok-4.7') {
  return createOpenAICompatibleProvider({ id, apiKey: API_KEY, model, fetch });
}

describe('tight-limit tiers (Groq free tier)', () => {
  const req = request({ maxTokens: 8000 });

  it('caps the output budget, because the tier counts it against tokens per minute', () => {
    const tight = { model: 'openai/gpt-oss-120b', tightLimits: { maxOutputTokens: 2000 } };
    expect(buildResponsesParams(tight, req).max_output_tokens).toBe(2000);
    // A smaller request keeps its own budget; without tight limits nothing is capped.
    expect(buildResponsesParams(tight, { ...req, maxTokens: 300 }).max_output_tokens).toBe(300);
    expect(buildResponsesParams({ model: 'openai/gpt-oss-120b' }, req).max_output_tokens).toBe(8000);
  });

  it('runs everything except answers on the second model, and never lets the SDK sleep through a 429', async () => {
    const tight = { maxOutputTokens: 2000, auxModel: 'openai/gpt-oss-20b' };
    const transport = fakeFetch((recorded) =>
      recorded.body.stream === true
        ? sseResponse(answerEvents(['ok']))
        : jsonResponse(429, { error: { message: 'slow down', type: 'tokens', code: 'rate_limit_exceeded' } }, { 'retry-after': '30' }),
    );
    const groq = createOpenAICompatibleProvider({
      id: 'groq',
      apiKey: API_KEY,
      model: 'openai/gpt-oss-120b',
      fetch: transport.fetch,
      tightLimits: tight,
    });

    for await (const _ of groq.stream(request({ purpose: 'answer' }))) void _;
    await expect(groq.generate(request({ purpose: 'overview' }))).rejects.toMatchObject({ kind: 'rate_limit', retryAfterMs: 30_000 });

    expect(transport.requests.map((r) => r.body.model)).toEqual(['openai/gpt-oss-120b', 'openai/gpt-oss-20b']);
    // One request each: the 429 came straight back instead of being retried inside the SDK.
    expect(transport.requests).toHaveLength(2);
  });

  it('asks the chain for the compact prompt only when limits are tight', () => {
    const base = { id: 'groq' as const, apiKey: 'test-key', model: 'openai/gpt-oss-120b' };
    expect(createOpenAICompatibleProvider({ ...base, tightLimits: { maxOutputTokens: 2000 } }).prefersCompactPrompt).toBe(true);
    expect(createOpenAICompatibleProvider(base).prefersCompactPrompt).toBe(false);
    expect(createOpenAICompatibleProvider(base).label).toBe('gpt-oss-120b (Groq)');
  });
});

describe('fallback models (a used-up daily allowance)', () => {
  const MAIN = 'openai/gpt-oss-120b';
  const SECOND = 'openai/gpt-oss-20b';
  const THIRD = 'qwen/qwen3.8-27b';
  const DAY_LIMIT_SECONDS = 1262;

  const limited = (retryAfterSeconds: number): Response =>
    jsonResponse(
      429,
      { error: { message: 'slow down', type: 'tokens', code: 'rate_limit_exceeded' } },
      { 'retry-after': String(retryAfterSeconds) },
    );
  const answered = (model: string, stream: boolean): Response =>
    stream
      ? sseResponse(answerEvents(['ok'], event('response.completed', { response: responseObject({ model }) })))
      : jsonResponse(200, responseObject({ model }));

  function groq(respond: (model: string, stream: boolean) => Response, fallbackModels: string[] = [SECOND, THIRD]) {
    const clock = { now: 1_000_000 };
    const transport = fakeFetch((recorded) => respond(String(recorded.body.model), recorded.body.stream === true));
    const provider = createOpenAICompatibleProvider({
      id: 'groq',
      apiKey: API_KEY,
      model: MAIN,
      fetch: transport.fetch,
      tightLimits: { maxOutputTokens: 2000, auxModel: SECOND },
      fallbackModels,
      now: () => clock.now,
    });
    return { provider, clock, asked: () => transport.requests.map((r) => r.body.model) };
  }

  it('answers with the next model when the main one is out for the day, and reports which one answered', async () => {
    const { provider, asked } = groq((model, stream) => (model === MAIN ? limited(DAY_LIMIT_SECONDS) : answered(model, stream)));

    const { text, summary } = await drain(provider.stream(request({ purpose: 'answer' })));

    expect(text).toBe('ok');
    expect(summary).toEqual({ model: SECOND, stopReason: 'completed' });
    expect(asked()).toEqual([MAIN, SECOND]);
  });

  it('does not switch models for a limit that clears in seconds: the chain waits for the better model', async () => {
    const { provider, asked } = groq((model, stream) => (model === MAIN ? limited(12) : answered(model, stream)));

    await expect(drain(provider.stream(request({ purpose: 'answer' })))).rejects.toMatchObject({
      kind: 'rate_limit',
      retryAfterMs: 12_000,
    });
    expect(asked()).toEqual([MAIN]);
  });

  it('stops asking a used-up model for a while, then tries it first again', async () => {
    const { provider, clock, asked } = groq((model, stream) => (model === MAIN ? limited(DAY_LIMIT_SECONDS) : answered(model, stream)));

    await drain(provider.stream(request({ purpose: 'answer' })));
    await drain(provider.stream(request({ purpose: 'answer' })));
    expect(asked()).toEqual([MAIN, SECOND, SECOND]);

    clock.now += 5 * 60_000 + 1;
    await drain(provider.stream(request({ purpose: 'answer' })));
    expect(asked()).toEqual([MAIN, SECOND, SECOND, MAIN, SECOND]);
  });

  it('comes back sooner to a model whose limit clears sooner', async () => {
    const { provider, clock, asked } = groq((model, stream) => (model === MAIN ? limited(90) : answered(model, stream)));

    await drain(provider.stream(request({ purpose: 'answer' })));
    clock.now += 91_000;
    await drain(provider.stream(request({ purpose: 'answer' })));

    expect(asked()).toEqual([MAIN, SECOND, MAIN, SECOND]);
  });

  it('reports the limit that clears soonest when every model is limited', async () => {
    const shortOnSecond = groq((model) => (model === MAIN ? limited(DAY_LIMIT_SECONDS) : limited(8)));
    // Eight seconds is worth waiting for, so the third model is left alone.
    await expect(drain(shortOnSecond.provider.stream(request({ purpose: 'answer' })))).rejects.toMatchObject({
      kind: 'rate_limit',
      retryAfterMs: 8000,
    });
    expect(shortOnSecond.asked()).toEqual([MAIN, SECOND]);

    const waits: Record<string, number> = { [MAIN]: DAY_LIMIT_SECONDS, [SECOND]: 600, [THIRD]: 300 };
    const allOut = groq((model) => limited(waits[model] ?? 1));
    await expect(drain(allOut.provider.stream(request({ purpose: 'answer' })))).rejects.toMatchObject({
      kind: 'rate_limit',
      retryAfterMs: 300_000,
    });
    expect(allOut.asked()).toEqual([MAIN, SECOND, THIRD]);
  });

  it('still tries the used-up models when nothing else is left', async () => {
    const { provider, asked } = groq(() => limited(DAY_LIMIT_SECONDS));

    await failure(() => drain(provider.stream(request({ purpose: 'answer' }))));
    await failure(() => drain(provider.stream(request({ purpose: 'answer' }))));

    expect(asked()).toEqual([MAIN, SECOND, THIRD, MAIN, SECOND, THIRD]);
  });

  it('treats any other failure as final', async () => {
    const { provider, asked } = groq(() => jsonResponse(401, { error: { message: 'bad key', code: 'invalid_api_key' } }));

    await expect(drain(provider.stream(request({ purpose: 'answer' })))).rejects.toMatchObject({ kind: 'auth' });
    expect(asked()).toEqual([MAIN]);
  });

  it('reports the model that was asked for when a fallback fails for another reason', async () => {
    const { provider, asked } = groq((model) =>
      model === MAIN ? limited(DAY_LIMIT_SECONDS) : jsonResponse(404, { error: { message: 'no such model', code: 'model_not_found' } }),
    );

    await expect(drain(provider.stream(request({ purpose: 'answer' })))).rejects.toMatchObject({
      kind: 'rate_limit',
      retryAfterMs: DAY_LIMIT_SECONDS * 1000,
    });
    expect(asked()).toEqual([MAIN, SECOND]);
  });

  it('lets summaries, which start on the second model, fall back too', async () => {
    const { provider, asked } = groq((model, stream) => (model === SECOND ? limited(DAY_LIMIT_SECONDS) : answered(model, stream)));

    const result = await provider.generate(request({ purpose: 'overview' }));

    expect(result).toMatchObject({ providerId: 'groq', model: THIRD, label: 'qwen3.8-27b (Groq)', text: 'The fee is $5,000 [2].' });
    expect(asked()).toEqual([SECOND, THIRD]);
  });

  it('changes nothing when no fallback models are configured', async () => {
    const { provider, asked } = groq(() => limited(DAY_LIMIT_SECONDS), []);

    await expect(drain(provider.stream(request({ purpose: 'answer' })))).rejects.toMatchObject({
      kind: 'rate_limit',
      retryAfterMs: DAY_LIMIT_SECONDS * 1000,
    });
    expect(asked()).toEqual([MAIN]);
  });
});

describe('buildResponsesParams', () => {
  it('uses instructions + input messages and never sends temperature', () => {
    const params = buildResponsesParams(
      { model: 'gpt-6.2-sol' },
      request({
        maxTokens: 8000,
        messages: [
          { role: 'user', content: 'First question' },
          { role: 'assistant', content: 'First answer [1]' },
          { role: 'user', content: 'And the fee?' },
        ],
      }),
    );

    expect(params).toEqual({
      model: 'gpt-6.2-sol',
      instructions: 'Answer from the sources only.',
      input: [
        { role: 'user', content: 'First question' },
        { role: 'assistant', content: 'First answer [1]' },
        { role: 'user', content: 'And the fee?' },
      ],
      max_output_tokens: 8000,
      store: false,
    });
    for (const banned of ['temperature', 'top_p', 'stream']) expect(params).not.toHaveProperty(banned);
  });

  it('asks for JSON through text.format with a strict schema', () => {
    const params = buildResponsesParams(
      { model: 'gpt-6.2-sol' },
      request({
        jsonSchema: {
          name: 'document overview!',
          schema: {
            type: 'object',
            properties: { summary: { type: 'string' }, docType: { type: 'string' } },
            required: ['summary'],
          },
        },
      }),
    );

    expect(params.text).toEqual({
      format: {
        type: 'json_schema',
        name: 'document_overview_',
        strict: true,
        schema: {
          type: 'object',
          properties: { summary: { type: 'string' }, docType: { type: 'string' } },
          // Strict mode requires every property to be listed.
          required: ['summary', 'docType'],
          additionalProperties: false,
        },
      },
    });
  });
});

describe('mapOpenAIError', () => {
  const headers = new Headers({ 'x-request-id': 'req_1' });
  const body = (code: string | null, message = 'details from the provider'): Record<string, unknown> => ({
    error: { message, type: 'invalid_request_error', param: null, code },
  });

  it('keeps how long a rate-limited provider asked us to wait', () => {
    const limited = APIError.generate(429, body('rate_limit_exceeded'), undefined, new Headers({ 'retry-after': '14' }));
    const mapped = mapOpenAIError(limited, 'groq');
    expect(mapped).toBeInstanceOf(ProviderLlmError);
    expect(mapped).toMatchObject({ kind: 'rate_limit', retryAfterMs: 14_000 });
    // No header, or not a rate limit: nothing to wait for.
    expect(mapOpenAIError(APIError.generate(429, body(null), undefined, headers), 'groq')).toMatchObject({ retryAfterMs: null });
    const busy = APIError.generate(503, body(null), undefined, new Headers({ 'retry-after': '5' }));
    expect(mapOpenAIError(busy, 'groq')).toMatchObject({ kind: 'overloaded', retryAfterMs: null });
  });

  it.each([
    ['AuthenticationError (401)', APIError.generate(401, body('invalid_api_key'), undefined, headers), 'auth', null],
    ['PermissionDeniedError (403)', APIError.generate(403, body(null), undefined, headers), 'auth', 'permission_denied'],
    ['NotFoundError (404)', APIError.generate(404, body('model_not_found'), undefined, headers), 'bad_request', 'model_not_found'],
    ['RateLimitError (429)', APIError.generate(429, body('rate_limit_exceeded'), undefined, headers), 'rate_limit', null],
    ['RateLimitError with no quota left', APIError.generate(429, body('insufficient_quota'), undefined, headers), 'rate_limit', 'insufficient_quota'],
    ['BadRequestError (400)', APIError.generate(400, body(null), undefined, headers), 'bad_request', null],
    ['BadRequestError, context too long', APIError.generate(400, body('context_length_exceeded'), undefined, headers), 'bad_request', 'context_too_long'],
    ['UnprocessableEntityError (422)', APIError.generate(422, body(null), undefined, headers), 'bad_request', null],
    ['InternalServerError (500)', APIError.generate(500, body(null), undefined, headers), 'server', null],
    ['InternalServerError (503)', APIError.generate(503, body(null), undefined, headers), 'overloaded', null],
    ['InternalServerError (504)', APIError.generate(504, body(null), undefined, headers), 'timeout', null],
    ['APIConnectionTimeoutError', new APIConnectionTimeoutError(), 'timeout', null],
    ['APIConnectionError', new APIConnectionError({ message: 'ECONNRESET' }), 'network', null],
    ['APIUserAbortError', new APIUserAbortError(), 'aborted', null],
    ['an unknown error', new Error('boom'), 'unknown', null],
  ] as const)('maps %s', (_name, sdkError, kind, code) => {
    const mapped = mapOpenAIError(sdkError, 'openai');

    expect(mapped).toBeInstanceOf(LlmError);
    expect(mapped.kind).toBe(kind);
    expect(mapped.providerId).toBe('openai');
    expect((mapped as ProviderLlmError).code).toBe(code);
  });

  it('generates the SDK classes the mapping relies on', () => {
    expect(APIError.generate(401, body(null), undefined, headers)).toBeInstanceOf(AuthenticationError);
    expect(APIError.generate(403, body(null), undefined, headers)).toBeInstanceOf(PermissionDeniedError);
    expect(APIError.generate(404, body(null), undefined, headers)).toBeInstanceOf(NotFoundError);
    expect(APIError.generate(429, body(null), undefined, headers)).toBeInstanceOf(RateLimitError);
    expect(APIError.generate(502, body(null), undefined, headers)).toBeInstanceOf(InternalServerError);
  });

  it('recognises the HTTP 400 that xAI sends for a wrong key', () => {
    const sdkError = APIError.generate(
      400,
      { code: 'Client specified an invalid argument', error: 'Incorrect API key provided: xa***yz. You can obtain an API key from https://console.x.ai.' },
      undefined,
      headers,
    );

    const mapped = mapOpenAIError(sdkError, 'xai');

    expect(mapped.kind).toBe('auth');
    expect(mapped.providerId).toBe('xai');
  });

  it('keeps the status but drops the provider message, which echoes part of the key', () => {
    const mapped = mapOpenAIError(
      APIError.generate(401, body('invalid_api_key', 'Incorrect API key provided: sk-test-abc***mnop.'), undefined, headers),
      'openai',
    );

    expect((mapped as ProviderLlmError).status).toBe(401);
    expect(mapped.message).not.toContain('sk-test');
    expect(mapped.cause).toBeUndefined();
  });

  it('reports a caller abort as aborted whatever the SDK threw', () => {
    expect(mapOpenAIError(new APIConnectionError({ message: 'terminated' }), 'xai', AbortSignal.abort()).kind).toBe('aborted');
  });
});

describe('openai-compatible provider (fake transport)', () => {
  it('streams output_text deltas from the Responses API and reports the served model', async () => {
    const transport = fakeFetch(() => sseResponse(answerEvents(['The fee is ', '$5,000 [2].'])));
    const openai = provider('openai', transport.fetch);

    const { text, events, summary } = await drain(openai.stream(request({ maxTokens: 3000 })));

    expect(text).toBe('The fee is $5,000 [2].');
    expect(events.filter((e) => e.text !== '')).toHaveLength(2);
    expect(summary).toEqual({ model: 'gpt-6.2-sol-2026-10-01', stopReason: 'completed' });
    expect(openai).toMatchObject({ id: 'openai', label: 'OpenAI gpt-6.2-sol', model: 'gpt-6.2-sol', isLocal: false });

    const sent = transport.requests[0];
    expect(sent?.url).toMatch(/\/responses$/);
    expect(sent?.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(sent?.body).toMatchObject({
      model: 'gpt-6.2-sol',
      instructions: 'Answer from the sources only.',
      max_output_tokens: 3000,
      stream: true,
      store: false,
    });
    expect(sent?.body).not.toHaveProperty('temperature');
  });

  it('talks to api.x.ai for Grok and labels it accordingly', async () => {
    const transport = fakeFetch(() =>
      sseResponse(answerEvents(['Grok says hi'], event('response.completed', { response: responseObject({ model: 'grok-4.7' }) }))),
    );
    const xai = provider('xai', transport.fetch);

    const { summary } = await drain(xai.stream(request()));

    expect(transport.requests[0]?.url).toBe('https://api.x.ai/v1/responses');
    expect(xai).toMatchObject({ id: 'xai', label: 'Grok 4.7', model: 'grok-4.7' });
    expect(summary).toEqual({ model: 'grok-4.7', stopReason: 'completed' });
  });

  it('never sends organisation or project headers from the environment', async () => {
    const transport = fakeFetch(() => sseResponse(answerEvents(['ok'])));

    await drain(provider('openai', transport.fetch).stream(request()));

    expect(transport.requests[0]?.headers.has('openai-organization')).toBe(false);
    expect(transport.requests[0]?.headers.has('openai-project')).toBe(false);
  });

  it('reports a truncated answer as max_tokens', async () => {
    const incomplete = event('response.incomplete', {
      response: responseObject({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }),
    });
    const transport = fakeFetch(() => sseResponse(answerEvents(['Cut off he'], incomplete)));

    const { text, summary } = await drain(provider('openai', transport.fetch).stream(request()));

    expect(text).toBe('Cut off he');
    expect(summary?.stopReason).toBe('max_tokens');
  });

  it.each([
    ['a content-filtered response', event('response.incomplete', { response: responseObject({ status: 'incomplete', incomplete_details: { reason: 'content_filter' } }) }), 'refusal'],
    ['a refusal part', event('response.refusal.done', { item_id: 'msg_1', output_index: 0, content_index: 0, refusal: 'I cannot help with that.' }), 'refusal'],
    ['a failed response (rate limit)', event('response.failed', { response: responseObject({ status: 'failed', error: { code: 'rate_limit_exceeded', message: 'slow down' } }) }), 'rate_limit'],
    ['a failed response (server)', event('response.failed', { response: responseObject({ status: 'failed', error: { code: 'server_error', message: 'oops' } }) }), 'server'],
    ['an error event', event('error', { code: 'server_error', message: 'oops', param: null }), 'server'],
  ] as const)('turns %s into an LlmError', async (_name, final, kind) => {
    const transport = fakeFetch(() => sseResponse(answerEvents(['Partial'], final)));

    const error = await failure(() => drain(provider('openai', transport.fetch).stream(request())));

    expect(error).toMatchObject({ name: 'LlmError', kind, providerId: 'openai' });
  });

  it('treats a stream that ends without a final event as a network failure', async () => {
    const transport = fakeFetch(() => sseResponse([textDelta('Half an ans')]));

    const error = await failure(() => drain(provider('openai', transport.fetch).stream(request())));

    expect(error).toMatchObject({ name: 'LlmError', kind: 'network' });
  });

  it.each([
    [401, 'invalid_api_key', 'auth'],
    [404, 'model_not_found', 'bad_request'],
    [429, 'insufficient_quota', 'rate_limit'],
    [500, null, 'server'],
  ] as const)('maps an HTTP %i response when streaming, without retrying', async (status, code, kind) => {
    const transport = fakeFetch(() => jsonResponse(status, { error: { message: 'nope', type: 'x', param: null, code } }));

    const error = await failure(() => drain(provider('openai', transport.fetch).stream(request())));

    expect(error).toMatchObject({ name: 'LlmError', kind, status });
    expect(transport.requests).toHaveLength(1);
  });

  it('generates without streaming and keeps the familiar label for a dated snapshot', async () => {
    const transport = fakeFetch(() => jsonResponse(200, responseObject()));

    const result = await provider('openai', transport.fetch).generate(request({ purpose: 'title', maxTokens: 5 }));

    expect(result).toEqual({
      providerId: 'openai',
      label: 'OpenAI gpt-6.2-sol',
      model: 'gpt-6.2-sol-2026-10-01',
      text: 'The fee is $5,000 [2].',
      stopReason: 'completed',
    });
    // The API rejects budgets below 16 tokens.
    expect(transport.requests[0]?.body).toMatchObject({ max_output_tokens: 16, stream: false, store: false });
  });

  it('turns a refusal in a non-streamed response into an LlmError', async () => {
    const refused = responseObject({
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'No.' }] }],
    });
    const transport = fakeFetch(() => jsonResponse(200, refused));

    const error = await failure(() => provider('xai', transport.fetch).generate(request()));

    expect(error).toMatchObject({ name: 'LlmError', kind: 'refusal', providerId: 'xai' });
  });

  it('stops promptly and reports "aborted" when the caller cancels', async () => {
    const controller = new AbortController();
    const transport = fakeFetch((_req, init) => hangingSseResponse(answerEvents(['Partial']).slice(0, 3), init?.signal));

    const error = await failure(async () => {
      for await (const chunk of provider('openai', transport.fetch).stream(request({ signal: controller.signal }))) {
        if (chunk.text) controller.abort();
      }
    });

    expect(error).toMatchObject({ name: 'LlmError', kind: 'aborted' });
  });
});
