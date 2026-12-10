import { afterEach, describe, expect, it, vi } from 'vitest';
import { AllProvidersFailedError, type LlmRequest } from '../../../src/llm/types.js';
import { REWRITE_TIMEOUT_MS, looksLikeFollowUp, rewriteQuery } from '../../../src/rag/rewrite.js';
import type { PriorTurn } from '../../../src/rag/types.js';
import { FakeChain, generateResult } from './fakes.js';

const HISTORY: PriorTurn[] = [
  { question: 'What is the notice period for employees?', answer: 'Employees must give 60 days notice [1].' },
];
const LLM = { privacyMode: 'standard' as const, order: ['anthropic' as const] };

describe('looksLikeFollowUp', () => {
  it.each([
    'and for contractors?',
    'What about part-time staff?',
    'Does it apply to managers as well as other people here?',
    'Is that the same in the 2023 version of the handbook?',
    'Why?',
    'notice period?',
  ])('follow-up: %s', (q) => {
    expect(looksLikeFollowUp(q)).toBe(true);
  });

  it.each([
    'What is the notice period for employees in the handbook?',
    'How many vacation days do new employees get each year?',
    '',
  ])('standalone: %s', (q) => {
    expect(looksLikeFollowUp(q)).toBe(false);
  });
});

describe('rewriteQuery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks the chain for a standalone query (purpose rewrite) and cleans the reply', async () => {
    const chain = new FakeChain({
      generate: () => Promise.resolve(generateResult('Standalone question: "What is the notice period for contractors?"\n')),
    });
    const out = await rewriteQuery('and for contractors?', HISTORY, { chain, llm: LLM });
    expect(out).toBe('What is the notice period for contractors?');
    const call = chain.generateCalls[0];
    expect(call?.req.purpose).toBe('rewrite');
    expect(call?.opts.privacyMode).toBe('standard');
    expect(call?.opts.order).toEqual(['anthropic']);
    const content = call?.req.messages[0]?.content ?? '';
    expect(content).toContain('<user>What is the notice period for employees?</user>');
    // Previous answers are shown without their citation markers.
    expect(content).toContain('<assistant>Employees must give 60 days notice.</assistant>');
    expect(content).toContain('<latest_message>and for contractors?</latest_message>');
  });

  it('returns the question unchanged without history (no LLM call)', async () => {
    const chain = new FakeChain();
    expect(await rewriteQuery('and for contractors?', [], { chain, llm: LLM })).toBe('and for contractors?');
    expect(chain.generateCalls).toHaveLength(0);
  });

  it('falls back to previous + current question when every provider fails', async () => {
    const chain = new FakeChain({ generate: () => Promise.reject(new AllProvidersFailedError([])) });
    expect(await rewriteQuery('and for contractors?', HISTORY, { chain, llm: LLM })).toBe(
      'What is the notice period for employees? and for contractors?',
    );
  });

  it('falls back when the reply is unusable', async () => {
    const chain = new FakeChain({ generate: () => Promise.resolve(generateResult('NOT_FOUND: no idea')) });
    expect(await rewriteQuery('and for contractors?', HISTORY, { chain, llm: LLM })).toBe(
      'What is the notice period for employees? and for contractors?',
    );
  });

  it('gives up after 8 seconds and aborts the request', async () => {
    vi.useFakeTimers();
    let seen: LlmRequest | undefined;
    const chain = new FakeChain({
      generate: (req) => {
        seen = req;
        return new Promise(() => undefined); // never settles
      },
    });
    const pending = rewriteQuery('and for contractors?', HISTORY, { chain, llm: LLM });
    await vi.advanceTimersByTimeAsync(REWRITE_TIMEOUT_MS - 1);
    expect(seen?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe('What is the notice period for employees? and for contractors?');
    expect(seen?.signal?.aborted).toBe(true);
    expect(REWRITE_TIMEOUT_MS).toBe(8000);
  });

  it('stops when the caller aborts', async () => {
    const controller = new AbortController();
    const chain = new FakeChain({
      generate: (_req, opts) =>
        new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    });
    const pending = rewriteQuery('and for contractors?', HISTORY, { chain, llm: LLM, signal: controller.signal });
    controller.abort();
    await expect(pending).resolves.toBe('What is the notice period for employees? and for contractors?');
  });
});
