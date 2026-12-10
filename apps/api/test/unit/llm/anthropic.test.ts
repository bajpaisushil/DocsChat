import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  NotFoundError,
  OverloadedError,
  PermissionDeniedError,
  RateLimitError,
} from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  SERVER_SIDE_FALLBACK_BETA,
  buildAnthropicParams,
  createAnthropicProvider,
  effortForModel,
  mapAnthropicError,
  supportsServerSideFallback,
} from '../../../src/llm/anthropic.js';
import { type ProviderLlmError } from '../../../src/llm/errors.js';
import { LlmError } from '../../../src/llm/types.js';
import { drain, failure, request } from './helpers.js';
import { fakeFetch, hangingSseResponse, jsonResponse, sseResponse, type SseEvent } from './sse.js';

const API_KEY = 'sk-ant-test-0123456789';

const messageStart = (model = 'claude-opus-5-5'): SseEvent => ({
  event: 'message_start',
  data: {
    type: 'message_start',
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  },
});
const blockStart = (index: number, block: Record<string, unknown>): SseEvent => ({
  event: 'content_block_start',
  data: { type: 'content_block_start', index, content_block: block },
});
const delta = (index: number, value: Record<string, unknown>): SseEvent => ({
  event: 'content_block_delta',
  data: { type: 'content_block_delta', index, delta: value },
});
const blockStop = (index: number): SseEvent => ({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
const messageDelta = (stopReason: string): SseEvent => ({
  event: 'message_delta',
  data: { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 12 } },
});
const messageStop: SseEvent = { event: 'message_stop', data: { type: 'message_stop' } };

function answerEvents(chunks: string[], stopReason = 'end_turn'): SseEvent[] {
  return [
    messageStart(),
    blockStart(0, { type: 'thinking', thinking: '', signature: '' }),
    delta(0, { type: 'thinking_delta', thinking: 'private reasoning that must never be shown' }),
    delta(0, { type: 'signature_delta', signature: 'sig' }),
    blockStop(0),
    blockStart(1, { type: 'text', text: '' }),
    ...chunks.map((text) => delta(1, { type: 'text_delta', text })),
    blockStop(1),
    messageDelta(stopReason),
    messageStop,
  ];
}

function finalMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text: 'Standalone question' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 4 },
    ...overrides,
  };
}

function apiErrorBody(type: string, message = 'details from the provider'): Record<string, unknown> {
  return { type: 'error', error: { type, message } };
}

describe('buildAnthropicParams', () => {
  const opts = { model: 'claude-opus-5-5', effort: 'high' as const };

  it('opts into the server-side refusal fallback and sets effort through output_config', () => {
    const params = buildAnthropicParams(opts, request({ maxTokens: 8000 }));

    expect(params).toEqual({
      model: 'claude-opus-5-5',
      max_tokens: 8000,
      system: 'Answer from the sources only.',
      messages: [{ role: 'user', content: 'What is the notice period?' }],
      output_config: { effort: 'high' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
  });

  it('never sends sampling parameters, a thinking budget or a prefill', () => {
    const params = buildAnthropicParams(
      opts,
      request({
        messages: [
          { role: 'user', content: 'First question' },
          { role: 'assistant', content: 'First answer' },
          { role: 'user', content: 'Follow-up' },
          { role: 'assistant', content: 'The answer is' },
        ],
      }),
    );

    for (const banned of ['temperature', 'top_p', 'top_k', 'thinking', 'budget_tokens', 'stream']) {
      expect(params).not.toHaveProperty(banned);
    }
    expect(JSON.stringify(params)).not.toContain('budget_tokens');
    // The trailing assistant turn would be a prefill, which current models reject.
    expect(params.messages.at(-1)).toEqual({ role: 'user', content: 'Follow-up' });
    expect(params.messages).toHaveLength(3);
  });

  it.each(['rewrite', 'title', 'overview'] as const)('runs %s requests at low effort', (purpose) => {
    expect(buildAnthropicParams(opts, request({ purpose })).output_config).toEqual({ effort: 'low' });
  });

  it('omits the beta and fallbacks for Haiku, which has no server-side fallback', () => {
    const params = buildAnthropicParams({ model: 'claude-haiku-5-5', effort: 'medium' }, request());

    expect(params).not.toHaveProperty('betas');
    expect(params).not.toHaveProperty('fallbacks');
    expect(params.output_config).toEqual({ effort: 'medium' });
    expect(supportsServerSideFallback('claude-haiku-5-5')).toBe(false);
    expect(supportsServerSideFallback('claude-sonnet-5-5')).toBe(true);
    expect(supportsServerSideFallback('claude-fable-5-2')).toBe(true);
  });

  it('asks for JSON through output_config.format with a schema the API accepts', () => {
    const params = buildAnthropicParams(
      opts,
      request({
        purpose: 'overview',
        jsonSchema: {
          name: 'overview',
          schema: {
            type: 'object',
            properties: {
              summary: { type: 'string', maxLength: 400 },
              keyPoints: { type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 6 },
            },
            required: ['summary', 'keyPoints'],
          },
        },
      }),
    );

    expect(params.output_config).toEqual({
      effort: 'low',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: {
            summary: { type: 'string', description: 'Constraints: maxLength: 400.' },
            keyPoints: { type: 'array', items: { type: 'string' }, description: 'Constraints: minItems: 3, maxItems: 6.' },
          },
          required: ['summary', 'keyPoints'],
          additionalProperties: false,
        },
      },
    });
  });

  it('leaves effort out for older models that reject it and caps it where needed', () => {
    expect(effortForModel('claude-opus-5-5', 'max')).toBe('max');
    expect(effortForModel('claude-fable-5-2', 'xhigh')).toBe('xhigh');
    expect(effortForModel('claude-haiku-5-5', 'low')).toBe('low');
    expect(effortForModel('claude-haiku-4-5', 'medium')).toBeUndefined();
    expect(effortForModel('claude-sonnet-4-5', 'medium')).toBeUndefined();
    expect(effortForModel('claude-3-7-sonnet-latest', 'medium')).toBeUndefined();
    expect(effortForModel('claude-opus-4-5', 'max')).toBe('high');
    expect(effortForModel('claude-sonnet-4-6', 'xhigh')).toBe('high');
    expect(effortForModel('claude-sonnet-4-6', 'max')).toBe('max');
    expect(buildAnthropicParams({ model: 'claude-haiku-4-5', effort: 'high' }, request())).not.toHaveProperty('output_config');
  });

  it('refuses to send a request with no user message', () => {
    expect(() => buildAnthropicParams(opts, request({ messages: [{ role: 'assistant', content: 'hi' }] }))).toThrow(LlmError);
  });
});

describe('mapAnthropicError', () => {
  const headers = new Headers({ 'request-id': 'req_1' });

  it.each([
    ['AuthenticationError (401)', APIError.generate(401, apiErrorBody('authentication_error'), undefined, headers), 'auth', null],
    ['PermissionDeniedError (403)', APIError.generate(403, apiErrorBody('permission_error'), undefined, headers), 'auth', 'permission_denied'],
    ['PaymentRequiredError (402)', APIError.generate(402, apiErrorBody('billing_error'), undefined, headers), 'rate_limit', 'insufficient_quota'],
    ['NotFoundError (404)', APIError.generate(404, apiErrorBody('not_found_error'), undefined, headers), 'bad_request', 'model_not_found'],
    ['RateLimitError (429)', APIError.generate(429, apiErrorBody('rate_limit_error'), undefined, headers), 'rate_limit', null],
    ['OverloadedError (529)', APIError.generate(529, apiErrorBody('overloaded_error'), undefined, headers), 'overloaded', null],
    ['ServiceUnavailableError (503)', APIError.generate(503, apiErrorBody('api_error'), undefined, headers), 'overloaded', null],
    ['GatewayTimeoutError (504)', APIError.generate(504, apiErrorBody('timeout_error'), undefined, headers), 'timeout', null],
    ['RequestTimeoutError (408)', APIError.generate(408, apiErrorBody('timeout_error'), undefined, headers), 'timeout', null],
    ['InternalServerError (500)', APIError.generate(500, apiErrorBody('api_error'), undefined, headers), 'server', null],
    ['BadRequestError (400)', APIError.generate(400, apiErrorBody('invalid_request_error'), undefined, headers), 'bad_request', null],
    ['UnprocessableEntityError (422)', APIError.generate(422, apiErrorBody('invalid_request_error'), undefined, headers), 'bad_request', null],
    ['APIConnectionTimeoutError', new APIConnectionTimeoutError(), 'timeout', null],
    ['APIConnectionError', new APIConnectionError({ message: 'socket hang up' }), 'network', null],
    ['APIUserAbortError', new APIUserAbortError(), 'aborted', null],
    ['a DOM AbortError', new DOMException('aborted', 'AbortError'), 'aborted', null],
    ['an unknown error', new Error('boom'), 'unknown', null],
  ] as const)('maps %s', (_name, sdkError, kind, code) => {
    const mapped = mapAnthropicError(sdkError);

    expect(mapped).toBeInstanceOf(LlmError);
    expect(mapped.kind).toBe(kind);
    expect(mapped.providerId).toBe('anthropic');
    expect((mapped as ProviderLlmError).code).toBe(code);
  });

  it('generates the SDK classes the mapping relies on', () => {
    expect(APIError.generate(401, apiErrorBody('authentication_error'), undefined, headers)).toBeInstanceOf(AuthenticationError);
    expect(APIError.generate(403, apiErrorBody('permission_error'), undefined, headers)).toBeInstanceOf(PermissionDeniedError);
    expect(APIError.generate(404, apiErrorBody('not_found_error'), undefined, headers)).toBeInstanceOf(NotFoundError);
    expect(APIError.generate(429, apiErrorBody('rate_limit_error'), undefined, headers)).toBeInstanceOf(RateLimitError);
    expect(APIError.generate(529, apiErrorBody('overloaded_error'), undefined, headers)).toBeInstanceOf(OverloadedError);
    expect(APIError.generate(500, apiErrorBody('api_error'), undefined, headers)).toBeInstanceOf(InternalServerError);
    expect(APIError.generate(400, apiErrorBody('invalid_request_error'), undefined, headers)).toBeInstanceOf(BadRequestError);
  });

  it.each([
    ['overloaded_error', 'overloaded'],
    ['rate_limit_error', 'rate_limit'],
    ['api_error', 'server'],
    ['authentication_error', 'auth'],
    ['invalid_request_error', 'bad_request'],
    ['something_new', 'unknown'],
  ] as const)('maps a mid-stream %s (no HTTP status) by its error type', (type, kind) => {
    // This is how the SDK raises an `event: error` received inside an open stream.
    const sdkError = new APIError(undefined, apiErrorBody(type), undefined, headers);

    expect(mapAnthropicError(sdkError).kind).toBe(kind);
  });

  it('reports a caller abort as aborted whatever the SDK threw', () => {
    const sdkError = new APIConnectionError({ message: 'terminated' });

    expect(mapAnthropicError(sdkError, AbortSignal.abort()).kind).toBe('aborted');
  });

  it('keeps the status but drops the provider message and the SDK error', () => {
    const mapped = mapAnthropicError(
      APIError.generate(401, apiErrorBody('authentication_error', `invalid x-api-key ${API_KEY}`), undefined, headers),
    );

    expect((mapped as ProviderLlmError).status).toBe(401);
    expect(mapped.message).not.toContain(API_KEY);
    expect(mapped.message).not.toContain('invalid x-api-key');
    expect(mapped.cause).toBeUndefined();
  });

  it('passes an LlmError through untouched', () => {
    const original = new LlmError('declined', 'refusal', 'anthropic');

    expect(mapAnthropicError(original)).toBe(original);
  });
});

describe('anthropic provider (fake transport)', () => {
  it('streams only text deltas and reports the model and stop reason', async () => {
    const transport = fakeFetch(() => sseResponse(answerEvents(['The notice ', 'period is 30 days [1].'])));
    const provider = createAnthropicProvider({ apiKey: API_KEY, model: 'claude-opus-5-5', effort: 'medium', fetch: transport.fetch });

    const { text, events, summary } = await drain(provider.stream(request()));

    expect(text).toBe('The notice period is 30 days [1].');
    expect(text).not.toContain('private reasoning');
    expect(events.filter((e) => e.text !== '')).toHaveLength(2);
    // Non-text activity (message start, thinking) surfaces as keep-alives so the chain knows it is alive.
    expect(events[0]).toEqual({ type: 'text', text: '' });
    expect(summary).toEqual({ model: 'claude-opus-5-5', stopReason: 'end_turn' });
    expect(provider).toMatchObject({ id: 'anthropic', label: 'Claude Opus 5.5', model: 'claude-opus-5-5', isLocal: false });
  });

  it('sends the fallback beta header, the key and a streaming body without sampling parameters', async () => {
    const transport = fakeFetch(() => sseResponse(answerEvents(['ok'])));
    const provider = createAnthropicProvider({ apiKey: API_KEY, model: 'claude-opus-5-5', effort: 'medium', fetch: transport.fetch });

    await drain(provider.stream(request({ maxTokens: 4000 })));

    const sent = transport.requests[0];
    expect(transport.requests).toHaveLength(1);
    expect(sent?.url).toContain('/v1/messages');
    expect(sent?.headers.get('anthropic-beta')).toContain(SERVER_SIDE_FALLBACK_BETA);
    expect(sent?.body).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: 4000,
      stream: true,
      fallbacks: 'default',
      output_config: { effort: 'medium' },
    });
    // `betas` travels as a header, never in the body.
    expect(sent?.body).not.toHaveProperty('betas');
    for (const banned of ['temperature', 'top_p', 'top_k', 'thinking']) expect(sent?.body).not.toHaveProperty(banned);
  });

  it('sends neither the beta header nor fallbacks for Haiku', async () => {
    const transport = fakeFetch(() => sseResponse(answerEvents(['ok'])));
    const provider = createAnthropicProvider({ apiKey: API_KEY, model: 'claude-haiku-5-5', effort: 'medium', fetch: transport.fetch });

    await drain(provider.stream(request()));

    expect(transport.requests[0]?.headers.get('anthropic-beta') ?? '').not.toContain('server-side-fallback');
    expect(transport.requests[0]?.body).not.toHaveProperty('fallbacks');
    expect(provider.label).toBe('Claude Haiku 5.5');
  });

  it('reports the substitute model after a server-side fallback', async () => {
    const transport = fakeFetch(() =>
      sseResponse([
        messageStart('claude-opus-5-5'),
        blockStart(0, {
          type: 'fallback',
          from: { model: 'claude-opus-5-5' },
          to: { model: 'claude-opus-4-8' },
          trigger: { type: 'refusal', category: 'cyber' },
        }),
        blockStop(0),
        blockStart(1, { type: 'text', text: '' }),
        delta(1, { type: 'text_delta', text: 'Answer from the substitute model.' }),
        blockStop(1),
        messageDelta('end_turn'),
        messageStop,
      ]),
    );
    const provider = createAnthropicProvider({ apiKey: API_KEY, model: 'claude-opus-5-5', effort: 'medium', fetch: transport.fetch });

    const { text, summary } = await drain(provider.stream(request()));

    expect(text).toBe('Answer from the substitute model.');
    expect(summary).toEqual({ model: 'claude-opus-4-8', stopReason: 'end_turn' });
  });

  it('turns a refusal into an LlmError even though the HTTP call succeeded', async () => {
    const transport = fakeFetch((req) =>
      req.body.stream === true
        ? sseResponse(answerEvents(['I started to answer'], 'refusal'))
        : jsonResponse(200, finalMessage({ content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: null } })),
    );
    const provider = createAnthropicProvider({ apiKey: API_KEY, model: 'claude-opus-5-5', effort: 'medium', fetch: transport.fetch });

    const streamError = await failure(() => drain(provider.stream(request())));
    const generateError = await failure(() => provider.generate(request({ purpose: 'rewrite' })));

    expect(streamError).toMatchObject({ name: 'LlmError', kind: 'refusal', providerId: 'anthropic' });
    expect(generateError).toMatchObject({ name: 'LlmError', kind: 'refusal', providerId: 'anthropic' });
  });

  it('generates without streaming and labels the model that served the answer', async () => {
    const transport = fakeFetch(() =>
      jsonResponse(
        200,
        finalMessage({
          model: 'claude-opus-4-8',
          content: [
            { type: 'thinking', thinking: 'hidden', signature: 'sig' },
            { type: 'text', text: 'Standalone ' },
            { type: 'text', text: 'question' },
          ],
        }),
      ),
    );
    const provider = createAnthropicProvider({ apiKey: API_KEY, model: 'claude-opus-5-5', effort: 'xhigh', fetch: transport.fetch });

    const result = await provider.generate(request({ purpose: 'rewrite', maxTokens: 1024 }));

    expect(result).toEqual({
      providerId: 'anthropic',
      label: 'Claude Opus 4.8',
      model: 'claude-opus-4-8',
      text: 'Standalone question',
      stopReason: 'end_turn',
    });
    expect(transport.requests[0]?.body).toMatchObject({ max_tokens: 1024, output_config: { effort: 'low' } });
    expect(transport.requests[0]?.body).not.toHaveProperty('stream');
  });

  it.each([
    [401, 'authentication_error', 'auth'],
    [404, 'not_found_error', 'bad_request'],
    [429, 'rate_limit_error', 'rate_limit'],
    [529, 'overloaded_error', 'overloaded'],
    [500, 'api_error', 'server'],
  ] as const)('maps an HTTP %i response when streaming, without retrying', async (status, type, kind) => {
    const transport = fakeFetch(() => jsonResponse(status, apiErrorBody(type)));
    const provider = createAnthropicProvider({ apiKey: API_KEY, model: 'claude-opus-5-5', effort: 'medium', fetch: transport.fetch });

    const error = await failure(() => drain(provider.stream(request())));

    expect(error).toMatchObject({ name: 'LlmError', kind, providerId: 'anthropic', status });
    // The chain falls back instead of the SDK retrying a streamed request.
    expect(transport.requests).toHaveLength(1);
  });

  it('maps an error event that arrives mid-stream', async () => {
    const transport = fakeFetch(() =>
      sseResponse([
        messageStart(),
        blockStart(0, { type: 'text', text: '' }),
        delta(0, { type: 'text_delta', text: 'Half an ans' }),
        { event: 'error', data: apiErrorBody('overloaded_error', 'Overloaded') },
      ]),
    );
    const provider = createAnthropicProvider({ apiKey: API_KEY, model: 'claude-opus-5-5', effort: 'medium', fetch: transport.fetch });

    const seen: string[] = [];
    const error = await failure(async () => {
      for await (const event of provider.stream(request())) seen.push(event.text);
    });

    expect(seen.join('')).toBe('Half an ans');
    expect(error).toMatchObject({ name: 'LlmError', kind: 'overloaded' });
  });

  it('stops promptly and reports "aborted" when the caller cancels', async () => {
    const controller = new AbortController();
    const transport = fakeFetch((_req, init) =>
      hangingSseResponse(
        [messageStart(), blockStart(0, { type: 'text', text: '' }), delta(0, { type: 'text_delta', text: 'Partial' })],
        init?.signal,
      ),
    );
    const provider = createAnthropicProvider({ apiKey: API_KEY, model: 'claude-opus-5-5', effort: 'medium', fetch: transport.fetch });

    const error = await failure(async () => {
      for await (const event of provider.stream(request({ signal: controller.signal }))) {
        if (event.text) controller.abort();
      }
    });

    expect(error).toMatchObject({ name: 'LlmError', kind: 'aborted' });
  });

  it('is available exactly when it has a key', async () => {
    const withKey = createAnthropicProvider({ apiKey: API_KEY, model: 'claude-opus-5-5', effort: 'medium' });
    const withoutKey = createAnthropicProvider({ apiKey: ' ', model: 'claude-opus-5-5', effort: 'medium' });

    expect(await withKey.isAvailable()).toEqual({ ok: true, detail: null });
    expect(await withoutKey.isAvailable()).toMatchObject({ ok: false, state: 'not_configured' });
  });
});
