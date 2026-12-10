import { ProviderLlmError } from '../../../src/llm/errors.js';
import { modelLabel } from '../../../src/llm/labels.js';
import {
  LlmError,
  type ChainStreamEvent,
  type LlmErrorKind,
  type LlmProvider,
  type LlmProviderId,
  type LlmRequest,
  type LlmResult,
  type LlmStreamSummary,
  type LlmTextEvent,
} from '../../../src/llm/types.js';

/** What a fake provider does on one call. The last behaviour repeats for later calls. */
export type Behaviour =
  | { kind: 'ok'; chunks: string[]; summary?: LlmStreamSummary; delayMs?: number; keepAlives?: number }
  | { kind: 'fail'; error: LlmErrorKind; afterChunks?: string[]; retryAfterMs?: number }
  /** Never finishes (until the request is aborted). */
  | { kind: 'hang'; afterChunks?: string[]; keepAlives?: number };

export interface FakeProvider extends LlmProvider {
  /** Number of stream()/generate() calls that actually started. */
  calls: number;
  requests: LlmRequest[];
  /** How many calls saw their signal abort. */
  aborts: number;
  behaviours: Behaviour[];
  available: { ok: boolean; detail: string | null; state?: 'not_configured' | 'unavailable' };
}

const DEFAULT_MODELS: Record<LlmProviderId, string> = {
  anthropic: 'claude-opus-5-5',
  openai: 'gpt-6.2-sol',
  xai: 'grok-4.7',
  groq: 'openai/gpt-oss-120b',
  ollama: 'qwen2.5:3b',
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeFailure(behaviour: Extract<Behaviour, { kind: 'fail' }>, id: LlmProviderId): LlmError {
  if (behaviour.retryAfterMs === undefined) return new LlmError(`fake ${behaviour.error}`, behaviour.error, id);
  return new ProviderLlmError(`fake ${behaviour.error}`, behaviour.error, id, { status: 429, retryAfterMs: behaviour.retryAfterMs });
}

/** Resolves never; rejects with an "aborted" LlmError when the signal fires. */
function untilAborted(signal: AbortSignal | undefined, id: LlmProviderId, onAbort: () => void): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const fire = (): void => {
      onAbort();
      reject(new LlmError('aborted', 'aborted', id));
    };
    if (signal?.aborted) fire();
    else signal?.addEventListener('abort', fire, { once: true });
  });
}

export function fakeProvider(
  id: LlmProviderId,
  behaviours: Behaviour[] = [{ kind: 'ok', chunks: ['Hello ', 'world'] }],
  overrides: { model?: string; isLocal?: boolean; prefersCompactPrompt?: boolean } = {},
): FakeProvider {
  const model = overrides.model ?? DEFAULT_MODELS[id];
  const next = (provider: FakeProvider): Behaviour => {
    const index = Math.min(provider.calls, provider.behaviours.length - 1);
    provider.calls += 1;
    const behaviour = provider.behaviours[index];
    if (!behaviour) throw new Error('fake provider has no behaviour');
    return behaviour;
  };

  const provider: FakeProvider = {
    id,
    label: modelLabel(id, model),
    model,
    isLocal: overrides.isLocal ?? id === 'ollama',
    prefersCompactPrompt: overrides.prefersCompactPrompt ?? false,
    calls: 0,
    requests: [],
    aborts: 0,
    behaviours,
    available: { ok: true, detail: null },
    isAvailable: () => Promise.resolve(provider.available),
    async *stream(req: LlmRequest): AsyncGenerator<LlmTextEvent, LlmStreamSummary | undefined> {
      const behaviour = next(provider);
      provider.requests.push(req);
      const keepAlives = behaviour.kind === 'fail' ? 0 : (behaviour.keepAlives ?? 0);
      for (let i = 0; i < keepAlives; i += 1) yield { type: 'text', text: '' };
      if (behaviour.kind === 'ok') {
        if (behaviour.delayMs) await sleep(behaviour.delayMs);
        for (const chunk of behaviour.chunks) yield { type: 'text', text: chunk };
        return behaviour.summary;
      }
      for (const chunk of behaviour.afterChunks ?? []) yield { type: 'text', text: chunk };
      if (behaviour.kind === 'fail') throw fakeFailure(behaviour, id);
      return untilAborted(req.signal, id, () => {
        provider.aborts += 1;
      });
    },
    async generate(req: LlmRequest): Promise<LlmResult> {
      const behaviour = next(provider);
      provider.requests.push(req);
      if (behaviour.kind === 'fail') throw fakeFailure(behaviour, id);
      if (behaviour.kind === 'hang') {
        return untilAborted(req.signal, id, () => {
          provider.aborts += 1;
        });
      }
      if (behaviour.delayMs) await sleep(behaviour.delayMs);
      return {
        providerId: id,
        label: provider.label,
        model: behaviour.summary?.model ?? model,
        text: behaviour.chunks.join(''),
        stopReason: behaviour.summary?.stopReason ?? 'end_turn',
      };
    },
  };
  return provider;
}

export function request(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    system: 'Answer from the sources only.',
    messages: [{ role: 'user', content: 'What is the notice period?' }],
    maxTokens: 500,
    purpose: 'answer',
    ...overrides,
  };
}

export async function collect(stream: AsyncIterable<ChainStreamEvent>): Promise<ChainStreamEvent[]> {
  const events: ChainStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/** Collects events until the stream throws; returns both. */
export async function collectUntilError(
  stream: AsyncIterable<ChainStreamEvent>,
): Promise<{ events: ChainStreamEvent[]; error: unknown }> {
  const events: ChainStreamEvent[] = [];
  try {
    for await (const event of stream) events.push(event);
  } catch (error) {
    return { events, error };
  }
  return { events, error: null };
}

export function doneEvent(events: ChainStreamEvent[]): Extract<ChainStreamEvent, { type: 'done' }> {
  const done = events.find((e) => e.type === 'done');
  if (!done) throw new Error('no done event');
  return done;
}

/** The text a client would show: deltas since the last reset. */
export function visibleText(events: ChainStreamEvent[]): string {
  let text = '';
  for (const event of events) {
    if (event.type === 'reset') text = '';
    if (event.type === 'text') text += event.text;
  }
  return text;
}

/** Reads a provider stream to the end: the visible text, the raw events and the generator's return value. */
export async function drain(
  iterable: AsyncIterable<LlmTextEvent>,
): Promise<{ text: string; events: LlmTextEvent[]; summary: LlmStreamSummary | undefined }> {
  const iterator = iterable[Symbol.asyncIterator]();
  const events: LlmTextEvent[] = [];
  let text = '';
  for (;;) {
    const step: IteratorResult<LlmTextEvent, unknown> = await iterator.next();
    if (step.done) return { text, events, summary: step.value as LlmStreamSummary | undefined };
    events.push(step.value);
    text += step.value.text;
  }
}

/** Runs `fn` and returns what it throws (fails the test when it does not throw). */
export async function failure(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to fail');
}
