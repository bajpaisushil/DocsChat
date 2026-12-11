import type { AnswerStatus, ChatStage, ProviderId, SentenceCheck, VerificationDTO } from '@docschat/shared';
import type { ChainOptions, LlmChain } from '../llm/types.js';
import type { Embedder, Reranker } from '../ml/types.js';

/* ================================================================================================
 * Question-answering contracts
 *
 *   question ─▶ (rewrite follow-ups into a standalone query)
 *            ─▶ hybrid retrieval over the user's CURRENT document versions (vector + keyword, RRF)
 *            ─▶ cross-encoder rerank ─▶ relevance gate ──(nothing relevant)──▶ not_found, no LLM call
 *            ─▶ grounded generation with numbered sources [n] (provider chain, streaming)
 *            ─▶ verification (citations exist, figures appear in cited sources, support check)
 *            ─▶ AnswerResult (the route persists it)
 *   If no LLM is reachable at any point → extractive "passages only" answer (still cited).
 * ============================================================================================== */

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  versionId: string;
  documentTitle: string;
  versionNumber: number;
  kind: 'text' | 'table';
  sectionPath: string;
  pageStart: number | null;
  pageEnd: number | null;
  content: string;
  flags: { suspicious?: boolean; ocr?: boolean };
  scores: {
    /** cosine similarity 0..1 (null if not a vector hit) */
    vector: number | null;
    /** ts_rank_cd (null if not a keyword hit) */
    keyword: number | null;
    /** reciprocal-rank-fusion score */
    rrf: number;
    /** cross-encoder logit (null if reranker disabled/unavailable) */
    rerank: number | null;
  };
}

export interface RetrieveParams {
  query: string;
  /** null = all of the user's documents */
  documentIds: string[] | null;
  /** Final number of passages (default 6). */
  topK?: number;
  /** Fused candidates compared in detail by the reranker (default 24; never fewer than topK). */
  fusedLimit?: number;
  signal?: AbortSignal;
}

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  /** Number of fused candidates considered before reranking. */
  candidateCount: number;
  /** Degraded modes are reported, never hidden. */
  mode: 'hybrid' | 'keyword_only' | 'vector_only';
  /**
   * Relevance gate verdict. 'none' means nothing in the user's documents is plausibly relevant —
   * the answerer must reply not_found without calling an LLM.
   */
  confidence: 'high' | 'medium' | 'low' | 'none';
  /** True when the user has no ready documents in scope at all. */
  noDocuments: boolean;
}

/** A retrieved chunk as presented to the model, numbered from 1. */
export interface SourcePassage extends RetrievedChunk {
  marker: number;
}

export interface PriorTurn {
  question: string;
  /** Previous answer text, or null if it should not be shown to the model (e.g. its sources changed). */
  answer: string | null;
}

export interface AnswerInput {
  userId: string;
  /** Privacy mode, bring-your-own keys and provider order for this user. */
  llm: Omit<ChainOptions, 'signal'>;
  question: string;
  /** Oldest first; at most the last 3 exchanges. */
  history: PriorTurn[];
  documentIds: string[] | null;
  /** The user's search settings for this question; the defaults when omitted. */
  search?: AnswerSearchOptions;
  signal: AbortSignal;
}

/** The two per-question search settings (see src/settings/rag-settings.ts for their limits). */
export interface AnswerSearchOptions {
  /** Passages the model reads ("top k"). */
  passagesPerAnswer: number;
  /** Candidates compared in detail before the best are kept. */
  searchDepth: number;
}

export type AnswerEvent =
  | { type: 'status'; stage: ChatStage; detail?: string }
  | { type: 'sources'; sources: SourcePassage[] }
  | { type: 'provider'; provider: ProviderId; model: string }
  | { type: 'delta'; text: string }
  | { type: 'reset'; reason: string }
  | { type: 'fallback'; from: string; to: string; reason: string }
  | { type: 'result'; result: AnswerResult };

export interface AnswerResult {
  /** Final markdown, with citation markers renumbered 1..n in order of first use. */
  content: string;
  answerStatus: AnswerStatus;
  provider: ProviderId;
  /** Human label of the model, or 'Passages only' for extractive. */
  model: string;
  fallbackReason: string | null;
  /** The passages actually cited in `content`, with their (renumbered) markers. */
  citations: SourcePassage[];
  verification: VerificationDTO;
}

export interface VerificationOutcome {
  /** Answer text with invalid markers removed and valid ones renumbered 1..n. */
  content: string;
  /** Cited passages, renumbered to match `content`. */
  citations: SourcePassage[];
  verification: VerificationDTO;
}

/** Injected collaborators (real ones are wired in src/deps.ts; tests pass fakes). */
export interface AnswerDeps {
  chain: LlmChain;
  /** null = embeddings unavailable → keyword-only retrieval */
  embedder: Embedder | null;
  /** null = reranker disabled/unavailable */
  reranker: Reranker | null;
}

/** Implemented by src/rag/answer.ts as `export async function* answerQuestion(...)`. */
export type AnswerFn = (input: AnswerInput, deps: AnswerDeps) => AsyncGenerator<AnswerEvent>;

export type { SentenceCheck };
