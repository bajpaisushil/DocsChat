import type { CloudProviderId, LocalLlmDTO, LocalModelOption, PullEvent } from '@docschat/shared';
import type {
  BuildOverviewFn,
  ChunkDocumentFn,
  DetectFileKindFn,
  DetectInjectionFn,
  ExtractiveOverviewFn,
  ParseDocumentFn,
} from './ingest/types.js';
import type { LlmChain } from './llm/types.js';
import type { Embedder, Reranker } from './ml/types.js';
import type { AnswerFn } from './rag/types.js';

/**
 * Everything the HTTP app and the ingestion pipeline need from the ML/LLM/ingest modules.
 * src/deps.ts builds the real thing; tests build fakes, so the API is testable without models,
 * network access or API keys.
 */

export interface IngestFns {
  detectFileKind: DetectFileKindFn;
  parseDocument: ParseDocumentFn;
  chunkDocument: ChunkDocumentFn;
  detectPromptInjection: DetectInjectionFn;
  buildOverview: BuildOverviewFn;
  extractiveOverview: ExtractiveOverviewFn;
}

/** Server-wide local model (Ollama) administration. */
export interface LocalLlmAdmin {
  status(): Promise<LocalLlmDTO>;
  /** Streams pull progress through `onEvent`; resolves when the pull ends (done or error event sent). */
  pull(model: string, onEvent: (event: PullEvent) => void, signal: AbortSignal): Promise<void>;
  /** Makes an installed model the active local model and returns the new status. */
  setActive(model: string): Promise<LocalLlmDTO>;
  /** Models offered for installation in Settings. */
  options: LocalModelOption[];
}

export interface AppDeps {
  chain: LlmChain;
  /** null = embeddings unavailable → keyword-only retrieval and un-embedded chunks. */
  embedder: Embedder | null;
  /** null = reranker disabled/unavailable. */
  reranker: Reranker | null;
  answerQuestion: AnswerFn;
  ingest: IngestFns;
  localLlm: LocalLlmAdmin;
  /** Curated model ids per cloud provider for the BYOK model picker. */
  suggestedModels: Record<CloudProviderId, string[]>;
  /** Start draining the job queue in this process (JOB_RUNNER=inline); a no-op with a worker process. */
  kickJobs(): void;
}

/** The subset the ingestion pipeline and job runner use. */
export type PipelineDeps = Pick<AppDeps, 'chain' | 'embedder' | 'ingest'>;
