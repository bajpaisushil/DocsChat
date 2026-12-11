import type { PrivacyMode, VerificationDTO } from '@docschat/shared';
import {
  AllProvidersFailedError,
  LlmError,
  type ChainStreamEvent,
  type LlmProviderId,
  type LlmRequest,
} from '../llm/types.js';
import { normalizeMarkerBrackets, normalizeMarkers } from './citations.js';
import { extractiveAnswer } from './extractive.js';
import {
  buildAnswerMessages,
  couldBeNotFoundPrefix,
  fitSourcesToBudget,
  NOT_FOUND_SENTINEL,
  parseNotFound,
} from './prompts.js';
import { retrieveWithTenant, type RetrievalDeps } from './retrieve.js';
import { looksLikeFollowUp, rewriteQuery } from './rewrite.js';
import type {
  AnswerDeps,
  AnswerEvent,
  AnswerFn,
  AnswerInput,
  AnswerResult,
  RetrievalResult,
  RetrieveParams,
  SourcePassage,
} from './types.js';
import { DEFAULT_NOT_FOUND_TEXT, verifyAnswer } from './verify.js';

/* ================================================================================================
 * Question answering (spec §4)
 *
 *   understanding (rewrite follow-ups) → searching → [not_found without an LLM call]
 *   → sources → reading → generating (streamed, with provider fallback) → verifying → result
 *
 * Provider failures never throw: when every provider fails the answer degrades to quoted passages.
 * When input.signal aborts, the generator stops and returns without a result (the route persists
 * whatever text was streamed as "stopped").
 * ============================================================================================== */

export type RetrieveFn = (userId: string, params: RetrieveParams, deps: RetrievalDeps) => Promise<RetrievalResult>;

/** Output budget per answer (for Claude it includes thinking tokens). */
export const ANSWER_MAX_TOKENS = { standard: 8000, compact: 1500 } as const;

export const PASSAGES_ONLY_LABEL = 'Passages only';
/** Model label for not_found answers decided by search alone (no LLM was called). */
export const SEARCH_ONLY_LABEL = 'Document search';

export const NO_DOCUMENTS_MESSAGE =
  "You haven't uploaded any documents yet, or they're still being processed. Add a document on the Documents page and ask again once it's ready.";
export const NO_SCOPED_DOCUMENTS_MESSAGE =
  "None of the selected documents are ready to search yet. Wait until they've finished processing, or search all documents.";
export const NOTHING_RELEVANT_MESSAGE = "I couldn't find anything about that in your documents.";
export const NOTHING_RELEVANT_SCOPED_MESSAGE = "I couldn't find anything about that in the selected documents.";

/**
 * Streams model text while making sure the NOT_FOUND sentinel never reaches the UI: the start of a
 * reply is held back until it can no longer be the sentinel (a few characters), and the sentinel
 * itself is scrubbed if a model writes it mid-answer.
 */
const SENTINEL_RE = new RegExp(`${NOT_FOUND_SENTINEL}[ \\t]*`, 'g');

export class SentinelFilter {
  private raw = '';
  private pending = '';
  private state: 'deciding' | 'answer' | 'not_found' = 'deciding';

  /** Everything received since the last reset, unfiltered. */
  get text(): string {
    return this.raw;
  }

  get isNotFound(): boolean {
    return this.state === 'not_found';
  }

  reset(): void {
    this.raw = '';
    this.pending = '';
    this.state = 'deciding';
  }

  /** Feed a text delta; returns the text that may be shown now (possibly ''). */
  push(text: string): string {
    this.raw += text;
    if (this.state === 'not_found') return '';
    if (this.state === 'answer') return this.scrub(text);
    if (parseNotFound(this.raw) !== null) {
      this.state = 'not_found';
      return '';
    }
    if (couldBeNotFoundPrefix(this.raw)) return '';
    this.state = 'answer';
    return this.scrub(this.raw);
  }

  /** End of stream: whatever was still held back. */
  end(): string {
    if (this.state === 'deciding') {
      if (parseNotFound(this.raw) !== null) {
        this.state = 'not_found';
        return '';
      }
      this.state = 'answer';
      this.pending = this.raw.replace(SENTINEL_RE, '');
    }
    if (this.state !== 'answer') return '';
    const rest = this.pending;
    this.pending = '';
    return rest;
  }

  private scrub(text: string): string {
    const buffer = (this.pending + text).replace(SENTINEL_RE, '');
    let hold = 0;
    for (let n = Math.min(NOT_FOUND_SENTINEL.length - 1, buffer.length); n > 0; n--) {
      if (NOT_FOUND_SENTINEL.startsWith(buffer.slice(-n))) {
        hold = n;
        break;
      }
    }
    this.pending = buffer.slice(buffer.length - hold);
    return buffer.slice(0, buffer.length - hold);
  }
}

const NOT_FOUND_VERIFICATION: VerificationDTO = { status: 'not_found', checkedSentences: 0, flagged: [], notes: [] };

function searchOnlyNotFound(content: string): AnswerResult {
  return {
    content,
    answerStatus: 'not_found',
    provider: 'extractive',
    model: SEARCH_ONLY_LABEL,
    fallbackReason: null,
    citations: [],
    verification: { ...NOT_FOUND_VERIFICATION, notes: [] },
  };
}

function readingDetail(sources: SourcePassage[]): string {
  const documents = new Set(sources.map((s) => s.documentId)).size;
  const passages = sources.length;
  return `Reading ${passages} ${passages === 1 ? 'passage' : 'passages'} from ${documents} ${documents === 1 ? 'document' : 'documents'}`;
}

function waitingDetail(label: string, waitMs: number): string {
  const seconds = Math.max(1, Math.ceil(waitMs / 1000));
  return `${label} is rate limited. Trying again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

/** Provider error text is shown to the user: keep it short and never echo anything key-like. */
function safeReason(reason: string): string {
  const line = (reason.split('\n')[0] ?? '')
    .replace(/\b(?:(?:sk|xai|key)-|gsk_)[A-Za-z0-9_-]{6,}/gi, '[key]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!line) return 'unavailable';
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

interface Failure {
  /** Label of the last provider tried (for the fallback event), if any. */
  from: string | null;
  /** Human-readable, shown under the answer. */
  reason: string;
}

const PASSAGES_SUFFIX = 'so here are the most relevant passages from your documents instead.';

function describeAllFailed(err: AllProvidersFailedError, privacyMode: PrivacyMode): Failure {
  if (!err.attempts.length) {
    return {
      from: null,
      reason:
        privacyMode === 'local_only'
          ? `Local-only mode is on and no local AI model is available, ${PASSAGES_SUFFIX}`
          : `No AI model is set up, ${PASSAGES_SUFFIX}`,
    };
  }
  const tried = err.attempts.map((a) => `${a.label}: ${safeReason(a.reason)}`).join('; ');
  return { from: err.attempts.at(-1)?.label ?? null, reason: `No AI model could answer (${tried}), ${PASSAGES_SUFFIX}` };
}

function passagesOnlyVerification(): VerificationDTO {
  return {
    status: 'passages_only',
    checkedSentences: 0,
    flagged: [],
    notes: ['No AI model was reachable, so these passages are quoted from your documents; nothing was generated.'],
  };
}

async function* runAnswer(
  input: AnswerInput,
  deps: AnswerDeps,
  retrieveFn: RetrieveFn,
): AsyncGenerator<AnswerEvent, void, undefined> {
  const { signal } = input;
  if (signal.aborted) return;
  // Small local models get a smaller prompt (§5).
  const compact = input.llm.privacyMode === 'local_only' || input.llm.order?.[0] === 'ollama';
  const question = input.question.trim();
  const history = input.history.slice(-3);
  const scoped = input.documentIds !== null;

  // 1. Understanding: follow-ups become a standalone SEARCH query (never shown to the model as fact).
  yield { type: 'status', stage: 'understanding' };
  let searchQuery = question;
  if (history.length && looksLikeFollowUp(question)) {
    searchQuery = await rewriteQuery(question, history, { chain: deps.chain, llm: input.llm, signal });
    if (signal.aborted) return;
  }

  // 2. Searching.
  yield { type: 'status', stage: 'searching' };
  let retrieval: RetrievalResult;
  try {
    retrieval = await retrieveFn(
      input.userId,
      {
        query: searchQuery,
        documentIds: input.documentIds,
        ...(input.search ? { topK: input.search.passagesPerAnswer, fusedLimit: input.search.searchDepth } : {}),
        signal,
      },
      { embedder: deps.embedder, reranker: deps.reranker },
    );
  } catch (err) {
    if (signal.aborted) return;
    throw err;
  }
  if (signal.aborted) return;
  if (retrieval.noDocuments) {
    yield { type: 'result', result: searchOnlyNotFound(scoped ? NO_SCOPED_DOCUMENTS_MESSAGE : NO_DOCUMENTS_MESSAGE) };
    return;
  }
  if (retrieval.confidence === 'none' || retrieval.chunks.length === 0) {
    // Nothing plausibly relevant: say so without asking a model (it could only guess).
    yield {
      type: 'result',
      result: searchOnlyNotFound(scoped ? NOTHING_RELEVANT_SCOPED_MESSAGE : NOTHING_RELEVANT_MESSAGE),
    };
    return;
  }

  // 3. Sources: exactly the passages the model will read, numbered from 1.
  const passagesPerAnswer = input.search?.passagesPerAnswer;
  const fit = (small: boolean) => ({ compact: small, ...(passagesPerAnswer === undefined ? {} : { passagesPerAnswer }) });
  const sources: SourcePassage[] = fitSourcesToBudget(retrieval.chunks, fit(compact)).map((chunk, i) => ({
    ...chunk,
    marker: i + 1,
  }));
  yield { type: 'sources', sources };
  yield { type: 'status', stage: 'reading', detail: readingDetail(sources) };

  // 4. Generating.
  yield { type: 'status', stage: 'generating' };
  const { system, messages } = buildAnswerMessages(question, sources, history, fit(compact));
  const request: LlmRequest = {
    system,
    messages,
    maxTokens: compact ? ANSWER_MAX_TOKENS.compact : ANSWER_MAX_TOKENS.standard,
    purpose: 'answer',
    signal,
  };
  // The same prompt with fewer, shorter passages (a prefix of the same numbered sources), for a
  // provider further down the chain that prefers a small prompt: a local model, or an API tier
  // with a tight tokens-per-minute allowance.
  if (!compact) request.compact = buildAnswerMessages(question, sources, history, fit(true));
  const filter = new SentinelFilter();
  let shownSinceReset = false;
  let current: { id: LlmProviderId; label: string } | null = null;
  let done: Extract<ChainStreamEvent, { type: 'done' }> | null = null;
  let failure: Failure | null = null;
  try {
    for await (const event of deps.chain.stream(request, { ...input.llm, signal })) {
      if (signal.aborted) return;
      switch (event.type) {
        case 'provider':
          current = { id: event.providerId, label: event.label };
          yield { type: 'provider', provider: event.providerId, model: event.label };
          break;
        case 'text': {
          const visible = filter.push(normalizeMarkerBrackets(event.text));
          if (visible) {
            shownSinceReset = true;
            yield { type: 'delta', text: visible };
          }
          break;
        }
        case 'reset':
          filter.reset();
          shownSinceReset = false;
          done = null;
          yield { type: 'reset', reason: event.reason };
          break;
        case 'fallback':
          yield { type: 'fallback', from: event.from, to: event.to, reason: event.reason };
          break;
        case 'waiting':
          yield { type: 'status', stage: 'generating', detail: waitingDetail(event.label, event.waitMs) };
          break;
        case 'done':
          done = event;
          break;
      }
    }
  } catch (err) {
    if (signal.aborted) return;
    if (err instanceof AllProvidersFailedError) failure = describeAllFailed(err, input.llm.privacyMode);
    else if (err instanceof LlmError) {
      const who = current?.label ?? 'The AI model';
      failure = { from: current?.label ?? null, reason: `${who} failed (${err.kind}), ${PASSAGES_SUFFIX}` };
    } else throw err;
  }
  if (signal.aborted) return;

  let text = '';
  if (!failure) {
    text = normalizeMarkers(done && done.text.trim() ? done.text : filter.text);
    if (!text.trim()) {
      failure = { from: current?.label ?? null, reason: `The AI model returned an empty answer, ${PASSAGES_SUFFIX}` };
    } else {
      const tail = filter.end();
      if (tail) {
        shownSinceReset = true;
        yield { type: 'delta', text: tail };
      }
    }
  }

  // 5. Every provider failed: quote the most relevant passages instead (still cited).
  if (failure) {
    if (shownSinceReset) yield { type: 'reset', reason: 'The AI model stopped before finishing its answer.' };
    if (failure.from) {
      yield { type: 'fallback', from: failure.from, to: PASSAGES_ONLY_LABEL, reason: 'No AI model could answer' };
    }
    yield { type: 'provider', provider: 'extractive', model: PASSAGES_ONLY_LABEL };
    const extractive = await extractiveAnswer(searchQuery, sources, { reranker: deps.reranker });
    if (signal.aborted) return;
    yield { type: 'delta', text: extractive.content };
    yield {
      type: 'result',
      result: {
        content: extractive.content,
        answerStatus: 'passages_only',
        provider: 'extractive',
        model: PASSAGES_ONLY_LABEL,
        fallbackReason: failure.reason,
        citations: extractive.citations,
        verification: passagesOnlyVerification(),
      },
    };
    return;
  }

  const provider = done?.providerId ?? current?.id ?? 'extractive';
  const model = done?.label ?? current?.label ?? PASSAGES_ONLY_LABEL;
  const fallbackReason = done?.fallbackReason ?? null;

  // The model said the documents don't contain the answer: keep its one-line explanation only.
  const explanation = parseNotFound(text);
  if (explanation !== null) {
    yield {
      type: 'result',
      result: {
        content: explanation || DEFAULT_NOT_FOUND_TEXT,
        answerStatus: 'not_found',
        provider,
        model,
        fallbackReason,
        citations: [],
        verification: { ...NOT_FOUND_VERIFICATION, notes: [] },
      },
    };
    return;
  }

  // 6. Verifying.
  yield { type: 'status', stage: 'verifying' };
  const outcome = await verifyAnswer(text, sources, { reranker: deps.reranker });
  if (signal.aborted) return;
  const notes = [...outcome.verification.notes];
  if (done?.stopReason && /max_tokens|length/i.test(done.stopReason)) {
    notes.push('The answer was cut off because it reached the length limit.');
  }
  yield {
    type: 'result',
    result: {
      content: outcome.content,
      answerStatus: outcome.verification.status,
      provider,
      model,
      fallbackReason,
      citations: outcome.citations,
      verification: { ...outcome.verification, notes },
    },
  };
}

/** Builds an answerer; tests and the eval harness may swap retrieval (e.g. to run without a database). */
export function createAnswerQuestion(options: { retrieve?: RetrieveFn } = {}): AnswerFn {
  const retrieveFn = options.retrieve ?? retrieveWithTenant;
  return (input, deps) => runAnswer(input, deps, retrieveFn);
}

/** The answerer wired to real retrieval (withTenant + Postgres). See AnswerFn in ./types.ts. */
export const answerQuestion: AnswerFn = createAnswerQuestion();
