import { describe, expect, it } from 'vitest';
import { AllProvidersFailedError, LlmError } from '../../../src/llm/types.js';
import {
  ANSWER_MAX_TOKENS,
  NOTHING_RELEVANT_MESSAGE,
  NOTHING_RELEVANT_SCOPED_MESSAGE,
  NO_DOCUMENTS_MESSAGE,
  PASSAGES_ONLY_LABEL,
  SentinelFilter,
  createAnswerQuestion,
  type RetrieveFn,
} from '../../../src/rag/answer.js';
import { EXTRACTIVE_HEADER } from '../../../src/rag/extractive.js';
import { ANSWER_SYSTEM_PROMPT } from '../../../src/rag/prompts.js';
import type {
  AnswerDeps,
  AnswerEvent,
  AnswerInput,
  AnswerResult,
  RetrievalResult,
  RetrieveParams,
  RetrievedChunk,
} from '../../../src/rag/types.js';
import {
  answerSteps,
  chunk,
  collect,
  eventTypes,
  FakeChain,
  FakeEmbedder,
  FakeReranker,
  generateResult,
  type FakeStreamStep,
} from './fakes.js';

const USER_ID = '00000000-0000-4000-8000-0000000000aa';
const NOTICE = chunk('The tenant must give 60 days written notice to terminate the lease.', {
  documentId: '10000000-0000-4000-8000-0000000000a1',
});
const RENT = chunk('Monthly rent is $1,200, due on the first day of each month.', {
  documentId: '10000000-0000-4000-8000-0000000000a2',
  documentTitle: 'House rules',
});

function retrieval(chunks: RetrievedChunk[], overrides: Partial<RetrievalResult> = {}): RetrievalResult {
  return { chunks, candidateCount: chunks.length, mode: 'hybrid', confidence: 'high', noDocuments: false, ...overrides };
}

function setup(result: RetrievalResult | RetrieveFn, chain: FakeChain, deps: Partial<AnswerDeps> = {}) {
  const calls: Array<{ userId: string; params: RetrieveParams }> = [];
  const answer = createAnswerQuestion({
    retrieve: (userId, params, retrievalDeps) => {
      calls.push({ userId, params });
      return typeof result === 'function' ? result(userId, params, retrievalDeps) : Promise.resolve(result);
    },
  });
  const allDeps: AnswerDeps = { chain, embedder: new FakeEmbedder(), reranker: new FakeReranker(), ...deps };
  return { answer, deps: allDeps, calls };
}

function input(overrides: Partial<AnswerInput> = {}): AnswerInput {
  return {
    userId: USER_ID,
    llm: { privacyMode: 'standard', order: ['anthropic', 'openai'] },
    question: 'How much notice must the tenant give?',
    history: [],
    documentIds: null,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function resultOf(events: AnswerEvent[]): AnswerResult {
  const last = events.at(-1);
  if (last?.type !== 'result') throw new Error(`expected a result, got ${last?.type ?? 'nothing'}`);
  return last.result;
}

function streamedText(events: AnswerEvent[]): string {
  let text = '';
  for (const e of events) {
    if (e.type === 'reset') text = '';
    if (e.type === 'delta') text += e.text;
  }
  return text;
}

/** Event types with runs of deltas collapsed into one. */
function shape(events: AnswerEvent[]): string[] {
  return eventTypes(events).filter((t, i, all) => t !== 'delta' || all[i - 1] !== 'delta');
}

const ANSWER = 'The tenant must give 60 days written notice [1]. Rent is $1,200 per month [2].';

describe('answerQuestion: happy path', () => {
  it('emits status → sources → provider/deltas → verifying → result, in order', async () => {
    const chain = new FakeChain({ stream: answerSteps(ANSWER) });
    const { answer, deps, calls } = setup(retrieval([NOTICE, RENT]), chain);
    const events = await collect(answer(input(), deps));

    expect(shape(events)).toEqual([
      'status:understanding',
      'status:searching',
      'sources',
      'status:reading',
      'status:generating',
      'provider',
      'delta',
      'status:verifying',
      'result',
    ]);
    expect(events).toContainEqual({ type: 'status', stage: 'reading', detail: 'Reading 2 passages from 2 documents' });
    expect(events).toContainEqual({ type: 'provider', provider: 'anthropic', model: 'Claude Opus 5.5' });
    const sourcesEvent = events.find((e) => e.type === 'sources');
    expect(sourcesEvent?.type === 'sources' && sourcesEvent.sources.map((s) => [s.marker, s.chunkId])).toEqual([
      [1, NOTICE.chunkId],
      [2, RENT.chunkId],
    ]);
    expect(streamedText(events)).toBe(ANSWER);

    const result = resultOf(events);
    expect(result).toMatchObject({
      content: ANSWER,
      answerStatus: 'verified',
      provider: 'anthropic',
      model: 'Claude Opus 5.5',
      fallbackReason: null,
    });
    expect(result.citations.map((c) => c.marker)).toEqual([1, 2]);

    expect(calls[0]).toEqual({
      userId: USER_ID,
      params: { query: 'How much notice must the tenant give?', documentIds: null, signal: expect.any(AbortSignal) as AbortSignal },
    });
    const call = chain.streamCalls[0];
    expect(call?.req).toMatchObject({ purpose: 'answer', system: ANSWER_SYSTEM_PROMPT, maxTokens: ANSWER_MAX_TOKENS.standard });
    expect(call?.req.messages[0]?.content).toContain('<source id="2" document="House rules"');
    expect(call?.opts).toMatchObject({ privacyMode: 'standard', order: ['anthropic', 'openai'] });
    expect(call?.opts.signal).toBeDefined();
  });

  it('flags a wrong number found by verification', async () => {
    const chain = new FakeChain({ stream: answerSteps('The tenant must give 90 days written notice to terminate the lease [1].') });
    const { answer, deps } = setup(retrieval([NOTICE]), chain);
    const result = resultOf(await collect(answer(input(), deps)));
    expect(result.answerStatus).toBe('partial');
    expect(result.verification.flagged).toEqual([
      expect.objectContaining({ flags: ['number_not_in_source'], detail: '“90” does not appear in source [1].' }),
    ]);
  });

  it('notes when the answer hit the length limit', async () => {
    const steps = answerSteps('The tenant must give 60 days written notice [1].').map((s) =>
      s.type === 'done' ? { ...s, stopReason: 'max_tokens' } : s,
    );
    const { answer, deps } = setup(retrieval([NOTICE]), new FakeChain({ stream: steps }));
    const result = resultOf(await collect(answer(input(), deps)));
    expect(result.verification.notes).toContain('The answer was cut off because it reached the length limit.');
  });
});

describe('answerQuestion: models with their own habits', () => {
  it('turns 【1】-style citations into [1] in the stream and the stored answer, and still verifies them', async () => {
    const written = 'The tenant must give 60 days written notice【1】. Rent is $1,200 per month【2†L1-L3】.';
    const chain = new FakeChain({
      stream: answerSteps(written, { providerId: 'groq', label: 'gpt-oss-120b (Groq)', model: 'openai/gpt-oss-120b', chunkSize: 5 }),
    });
    const { answer, deps } = setup(retrieval([NOTICE, RENT]), chain);
    const events = await collect(answer(input(), deps));

    expect(streamedText(events)).not.toMatch(/[【】]/);
    const result = resultOf(events);
    expect(result.content).toBe('The tenant must give 60 days written notice[1]. Rent is $1,200 per month[2].');
    expect(result.answerStatus).toBe('verified');
    expect(result.citations.map((c) => c.marker)).toEqual([1, 2]);
  });

  it('shows a waiting status while a rate-limited provider is retried', async () => {
    const steps = answerSteps(ANSWER, { providerId: 'groq', label: 'gpt-oss-120b (Groq)', model: 'openai/gpt-oss-120b' });
    const chain = new FakeChain({
      stream: [
        { type: 'provider', providerId: 'groq', label: 'gpt-oss-120b (Groq)', model: 'openai/gpt-oss-120b' },
        { type: 'waiting', providerId: 'groq', label: 'gpt-oss-120b (Groq)', waitMs: 11_400 },
        ...steps,
      ],
    });
    const { answer, deps } = setup(retrieval([NOTICE, RENT]), chain);
    const events = await collect(answer(input(), deps));

    expect(events).toContainEqual({
      type: 'status',
      stage: 'generating',
      detail: 'gpt-oss-120b (Groq) is rate limited. Trying again in 12 seconds',
    });
    expect(resultOf(events)).toMatchObject({ answerStatus: 'verified', provider: 'groq', fallbackReason: null });
  });

  it('offers a smaller prompt for providers that prefer one, built from the same numbered sources', async () => {
    const six = Array.from({ length: 6 }, (_, i) => chunk(`The tenant must give 60 days notice, clause ${i + 10}.`));
    const chain = new FakeChain({ stream: answerSteps('The tenant must give 60 days notice [1].') });
    const { answer, deps } = setup(retrieval(six), chain);
    await collect(answer(input(), deps));

    const req = chain.streamCalls[0]?.req;
    expect(req?.messages[0]?.content).toContain('<source id="6"');
    expect(req?.compact?.system).toBe(ANSWER_SYSTEM_PROMPT);
    expect(req?.compact?.messages[0]?.content).toContain('<source id="4"');
    expect(req?.compact?.messages[0]?.content).not.toContain('<source id="5"');
    // Already compact (local-only): no second variant.
    const local = new FakeChain({ stream: answerSteps('The tenant must give 60 days notice [1].') });
    const second = setup(retrieval(six), local);
    await collect(second.answer(input({ llm: { privacyMode: 'local_only' } }), second.deps));
    expect(local.streamCalls[0]?.req.compact).toBeUndefined();
  });
});

describe('answerQuestion: not found', () => {
  it('turns the NOT_FOUND sentinel into a not_found answer; the sentinel never streams', async () => {
    for (const reply of [
      'NOT_FOUND: The documents do not mention a parking fee [1].',
      '  **NOT_FOUND:** The documents do not mention a parking fee.\n\nBut here is something else [1].',
    ]) {
      const chain = new FakeChain({ stream: answerSteps(reply, { chunkSize: 2 }) });
      const { answer, deps } = setup(retrieval([NOTICE, RENT]), chain);
      const events = await collect(answer(input(), deps));
      expect(events.filter((e) => e.type === 'delta')).toEqual([]);
      expect(shape(events)).not.toContain('status:verifying');
      expect(resultOf(events)).toMatchObject({
        content: 'The documents do not mention a parking fee.',
        answerStatus: 'not_found',
        provider: 'anthropic',
        citations: [],
        verification: { status: 'not_found', checkedSentences: 0, flagged: [] },
      });
    }
  });

  it('does not call any LLM when the relevance gate says none', async () => {
    const chain = new FakeChain({ stream: answerSteps('should never be used') });
    const { answer, deps } = setup(retrieval([NOTICE], { confidence: 'none' }), chain);
    const events = await collect(answer(input(), deps));
    expect(shape(events)).toEqual(['status:understanding', 'status:searching', 'result']);
    expect(resultOf(events)).toMatchObject({
      content: NOTHING_RELEVANT_MESSAGE,
      answerStatus: 'not_found',
      provider: 'extractive',
      citations: [],
      fallbackReason: null,
      verification: { status: 'not_found' },
    });
    expect(chain.streamCalls).toHaveLength(0);
    expect(chain.generateCalls).toHaveLength(0);

    const scoped = setup(retrieval([], { confidence: 'none' }), chain);
    const scopedResult = resultOf(
      await collect(scoped.answer(input({ documentIds: ['10000000-0000-4000-8000-0000000000a1'] }), scoped.deps)),
    );
    expect(scopedResult.content).toBe(NOTHING_RELEVANT_SCOPED_MESSAGE);
  });

  it('says so when there are no documents to search', async () => {
    const chain = new FakeChain();
    const { answer, deps } = setup(retrieval([], { noDocuments: true, confidence: 'none' }), chain);
    const result = resultOf(await collect(answer(input(), deps)));
    expect(result).toMatchObject({ content: NO_DOCUMENTS_MESSAGE, answerStatus: 'not_found', citations: [] });
    expect(chain.streamCalls).toHaveLength(0);
  });
});

describe('answerQuestion: provider failures', () => {
  const allFailed = new AllProvidersFailedError([
    { providerId: 'anthropic', label: 'Claude Opus 5.5', reason: 'rate limited' },
    { providerId: 'openai', label: 'OpenAI gpt-6.2-sol', reason: 'timed out' },
  ]);

  it('degrades to passages_only with citations when every provider fails', async () => {
    const chain = new FakeChain({ stream: [{ type: 'throw', error: allFailed }] });
    const { answer, deps } = setup(retrieval([NOTICE, RENT]), chain);
    const events = await collect(answer(input(), deps));
    expect(shape(events)).toEqual([
      'status:understanding',
      'status:searching',
      'sources',
      'status:reading',
      'status:generating',
      'fallback',
      'provider',
      'delta',
      'result',
    ]);
    expect(events).toContainEqual({
      type: 'fallback',
      from: 'OpenAI gpt-6.2-sol',
      to: PASSAGES_ONLY_LABEL,
      reason: 'No AI model could answer',
    });
    expect(events).toContainEqual({ type: 'provider', provider: 'extractive', model: PASSAGES_ONLY_LABEL });
    const result = resultOf(events);
    expect(result.answerStatus).toBe('passages_only');
    expect(result.provider).toBe('extractive');
    expect(result.model).toBe('Passages only');
    expect(result.content.startsWith(EXTRACTIVE_HEADER)).toBe(true);
    expect(result.citations.map((c) => c.marker)).toEqual([1, 2]);
    expect(result.content).toContain('[1]');
    expect(result.fallbackReason).toContain('Claude Opus 5.5: rate limited');
    expect(result.fallbackReason).toContain('OpenAI gpt-6.2-sol: timed out');
    expect(result.verification.status).toBe('passages_only');
    expect(streamedText(events)).toBe(result.content);
  });

  it('discards partial text (reset) before showing passages', async () => {
    const chain = new FakeChain({
      stream: [
        { type: 'provider', providerId: 'anthropic', label: 'Claude Opus 5.5', model: 'claude-opus-5-5' },
        { type: 'text', text: 'The tenant must give ' },
        { type: 'throw', error: allFailed },
      ],
    });
    const { answer, deps } = setup(retrieval([NOTICE]), chain);
    const events = await collect(answer(input(), deps));
    expect(shape(events).slice(5)).toEqual(['provider', 'delta', 'reset', 'fallback', 'provider', 'delta', 'result']);
    expect(streamedText(events)).toBe(resultOf(events).content);
  });

  it('explains local-only mode when no provider is available', async () => {
    const chain = new FakeChain({ stream: [{ type: 'throw', error: new AllProvidersFailedError([]) }] });
    const { answer, deps } = setup(retrieval([NOTICE]), chain);
    const events = await collect(answer(input({ llm: { privacyMode: 'local_only' } }), deps));
    expect(events.some((e) => e.type === 'fallback')).toBe(false);
    expect(resultOf(events).fallbackReason).toMatch(/^Local-only mode is on/);
  });

  it('treats a stray provider error and an empty answer as failures too', async () => {
    const llmError = new FakeChain({ stream: [{ type: 'throw', error: new LlmError('boom', 'server', 'anthropic') }] });
    const a = setup(retrieval([NOTICE]), llmError);
    expect(resultOf(await collect(a.answer(input(), a.deps))).answerStatus).toBe('passages_only');

    const empty = new FakeChain({ stream: answerSteps('   ') });
    const b = setup(retrieval([NOTICE]), empty);
    const result = resultOf(await collect(b.answer(input(), b.deps)));
    expect(result.answerStatus).toBe('passages_only');
    expect(result.fallbackReason).toMatch(/empty answer/);
  });

  it('keeps only the second provider’s text after a mid-stream reset', async () => {
    const second = 'The tenant must give 60 days written notice [1].';
    const steps: FakeStreamStep[] = [
      { type: 'provider', providerId: 'anthropic', label: 'Claude Opus 5.5', model: 'claude-opus-5-5' },
      { type: 'text', text: 'The tenant must give 90 da' },
      { type: 'reset', reason: 'Claude Opus 5.5 stopped responding' },
      { type: 'fallback', from: 'Claude Opus 5.5', to: 'OpenAI gpt-6.2-sol', reason: 'Claude Opus 5.5 stopped responding' },
      ...answerSteps(second, {
        providerId: 'openai',
        label: 'OpenAI gpt-6.2-sol',
        model: 'gpt-6.2-sol',
        fallbackReason: 'Claude Opus 5.5 stopped responding, so OpenAI gpt-6.2-sol answered',
      }),
    ];
    const { answer, deps } = setup(retrieval([NOTICE]), new FakeChain({ stream: steps }));
    const events = await collect(answer(input(), deps));
    expect(shape(events).slice(5)).toEqual([
      'provider',
      'delta',
      'reset',
      'fallback',
      'provider',
      'delta',
      'status:verifying',
      'result',
    ]);
    const result = resultOf(events);
    expect(result.content).toBe(second);
    expect(result.content).not.toContain('90');
    expect(streamedText(events)).toBe(second);
    expect(result).toMatchObject({
      provider: 'openai',
      model: 'OpenAI gpt-6.2-sol',
      answerStatus: 'verified',
      fallbackReason: 'Claude Opus 5.5 stopped responding, so OpenAI gpt-6.2-sol answered',
    });
  });
});

describe('answerQuestion: conversation, budget, abort, errors', () => {
  it('rewrites follow-ups for search only; the model sees the user’s words and the history', async () => {
    const chain = new FakeChain({
      stream: answerSteps('Contractors must give 60 days written notice [1].'),
      generate: () => Promise.resolve(generateResult('What notice must contractors give to terminate the lease?')),
    });
    const { answer, deps, calls } = setup(retrieval([NOTICE]), chain);
    const history = [{ question: 'What notice must employees give?', answer: 'Employees give 30 days [1].' }];
    await collect(answer(input({ question: 'and for contractors?', history }), deps));
    expect(chain.generateCalls[0]?.req.purpose).toBe('rewrite');
    expect(calls[0]?.params.query).toBe('What notice must contractors give to terminate the lease?');
    const prompt = chain.streamCalls[0]?.req.messages[0]?.content ?? '';
    expect(prompt).toContain('<question>\nand for contractors?\n</question>');
    expect(prompt).toContain('<user>What notice must employees give?</user>');
    expect(prompt).not.toContain('What notice must contractors give to terminate the lease?');
  });

  it('does not rewrite a standalone question', async () => {
    const chain = new FakeChain({ stream: answerSteps('The tenant must give 60 days written notice [1].') });
    const { answer, deps, calls } = setup(retrieval([NOTICE]), chain);
    const question = 'How many days of written notice must the tenant give to terminate the lease?';
    await collect(answer(input({ question, history: [{ question: 'Hi there, what is this lease about?', answer: null }] }), deps));
    expect(chain.generateCalls).toHaveLength(0);
    expect(calls[0]?.params.query).toBe(question);
  });

  it('uses the compact budget for local-only users and when Ollama comes first', async () => {
    const six = Array.from({ length: 6 }, (_, i) => chunk(`The tenant must give 60 days notice, clause ${i + 10}.`));
    for (const llm of [{ privacyMode: 'local_only' as const }, { privacyMode: 'standard' as const, order: ['ollama' as const] }]) {
      const chain = new FakeChain({ stream: answerSteps('The tenant must give 60 days notice [1].') });
      const { answer, deps } = setup(retrieval(six), chain);
      const events = await collect(answer(input({ llm }), deps));
      const sourcesEvent = events.find((e) => e.type === 'sources');
      expect(sourcesEvent?.type === 'sources' && sourcesEvent.sources).toHaveLength(4);
      expect(chain.streamCalls[0]?.req.maxTokens).toBe(ANSWER_MAX_TOKENS.compact);
      expect(chain.streamCalls[0]?.opts.privacyMode).toBe(llm.privacyMode);
    }
    const chain = new FakeChain({ stream: answerSteps('The tenant must give 60 days notice [1].') });
    const { answer, deps } = setup(retrieval(six), chain);
    const events = await collect(answer(input(), deps));
    const sourcesEvent = events.find((e) => e.type === 'sources');
    expect(sourcesEvent?.type === 'sources' && sourcesEvent.sources).toHaveLength(6);
  });

  it("searches and reads with the user's search settings; the smaller prompt keeps its share", async () => {
    const ten = Array.from({ length: 10 }, (_, i) => chunk(`The tenant must give 60 days notice, clause ${i + 10}.`));
    const chain = new FakeChain({ stream: answerSteps('The tenant must give 60 days notice [1].') });
    const { answer, deps, calls } = setup(retrieval(ten), chain);
    const events = await collect(answer(input({ search: { passagesPerAnswer: 9, searchDepth: 36 } }), deps));

    expect(calls[0]?.params).toMatchObject({ topK: 9, fusedLimit: 36 });
    const sourcesEvent = events.find((e) => e.type === 'sources');
    expect(sourcesEvent?.type === 'sources' && sourcesEvent.sources).toHaveLength(9);
    const req = chain.streamCalls[0]?.req;
    expect(req?.messages[0]?.content).toContain('<source id="9"');
    expect(req?.messages[0]?.content).not.toContain('<source id="10"');
    // 9 passages → 6 in the smaller prompt (the same 4-of-6 share as the defaults).
    expect(req?.compact?.messages[0]?.content).toContain('<source id="6"');
    expect(req?.compact?.messages[0]?.content).not.toContain('<source id="7"');
  });

  it('leaves the search limits to the defaults when no settings are passed', async () => {
    const chain = new FakeChain({ stream: answerSteps('The tenant must give 60 days notice [1].') });
    const { answer, deps, calls } = setup(retrieval([NOTICE]), chain);
    await collect(answer(input(), deps));
    expect(calls[0]?.params).not.toHaveProperty('topK');
    expect(calls[0]?.params).not.toHaveProperty('fusedLimit');
  });

  it('stops without a result when the client aborts mid-stream', async () => {
    const controller = new AbortController();
    const chain = new FakeChain({
      stream: [
        { type: 'provider', providerId: 'anthropic', label: 'Claude Opus 5.5', model: 'claude-opus-5-5' },
        { type: 'text', text: 'The tenant must give ' },
        { type: 'hang' },
      ],
    });
    const { answer, deps } = setup(retrieval([NOTICE]), chain);
    const events: AnswerEvent[] = [];
    for await (const event of answer(input({ signal: controller.signal }), deps)) {
      events.push(event);
      if (event.type === 'delta') controller.abort();
    }
    expect(events.at(-1)?.type).toBe('delta');
    expect(events.some((e) => e.type === 'result')).toBe(false);
  });

  it('returns immediately when already aborted, and swallows abort errors from retrieval', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const chain = new FakeChain();
    const first = setup(retrieval([NOTICE]), chain);
    expect(await collect(first.answer(input({ signal: aborted.signal }), first.deps))).toEqual([]);

    const controller = new AbortController();
    const second = setup(() => {
      controller.abort();
      return Promise.reject(new DOMException('aborted', 'AbortError'));
    }, chain);
    const events = await collect(second.answer(input({ signal: controller.signal }), second.deps));
    expect(events.some((e) => e.type === 'result')).toBe(false);
  });

  it('lets unexpected errors propagate', async () => {
    const failingRetrieval = setup(() => Promise.reject(new Error('database is down')), new FakeChain());
    await expect(collect(failingRetrieval.answer(input(), failingRetrieval.deps))).rejects.toThrow('database is down');

    const buggyChain = new FakeChain({ stream: [{ type: 'throw', error: new TypeError('bug in provider') }] });
    const buggy = setup(retrieval([NOTICE]), buggyChain);
    await expect(collect(buggy.answer(input(), buggy.deps))).rejects.toThrow('bug in provider');
  });
});

describe('SentinelFilter', () => {
  function run(chunks: string[]): { shown: string; filter: SentinelFilter } {
    const filter = new SentinelFilter();
    let shown = '';
    for (const c of chunks) shown += filter.push(c);
    shown += filter.end();
    return { shown, filter };
  }

  it('holds back only while the reply could be the sentinel', () => {
    const filter = new SentinelFilter();
    expect(filter.push('No')).toBe('');
    expect(filter.push('t all tenants')).toBe('Not all tenants');
    expect(filter.push(' qualify.')).toBe(' qualify.');
  });

  it('detects the sentinel split across deltas', () => {
    const { shown, filter } = run(['NO', 'T_F', 'OUND', ': nothing here']);
    expect(shown).toBe('');
    expect(filter.isNotFound).toBe(true);
    expect(filter.text).toBe('NOT_FOUND: nothing here');
  });

  it('scrubs a sentinel written mid-answer, even across deltas', () => {
    expect(run(['Rent is $1,200 [1]. NOT_', 'FOUND: parking is not covered.']).shown).toBe(
      'Rent is $1,200 [1]. parking is not covered.',
    );
    expect(run(['Ends with NOT']).shown).toBe('Ends with NOT');
  });

  it('starts over after a reset', () => {
    const filter = new SentinelFilter();
    filter.push('NOT_FOUND: x');
    filter.reset();
    expect(filter.isNotFound).toBe(false);
    expect(filter.push('Answer')).toBe('Answer');
  });
});
