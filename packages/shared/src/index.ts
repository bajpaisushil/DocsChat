/**
 * @docschat/shared — the API contract between @docschat/api (Express) and @docschat/web (Next.js).
 *
 * RULES
 *  - Types only. No runtime values (no enums, no consts, no functions) so both sides can
 *    `import type { ... } from '@docschat/shared'` with zero runtime coupling.
 *  - Every JSON body the API sends or accepts is described here. If you change a shape,
 *    change it here first, then fix both sides until `npm run typecheck` passes.
 *  - Dates are ISO-8601 strings. IDs are UUID strings.
 */

export type ISODate = string;

/* ------------------------------------------------------------------------------------------------
 * Errors — every non-2xx JSON response has this body.
 * ---------------------------------------------------------------------------------------------- */

export type ApiErrorCode =
  | 'bad_request'
  | 'validation_failed'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'duplicate_document'
  | 'payload_too_large'
  | 'unsupported_file_type'
  | 'upload_incomplete'
  | 'rate_limited'
  | 'unavailable'
  | 'internal';

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode;
    /** Human-readable, safe to show in the UI. Never contains document content. */
    message: string;
    details?: unknown;
  };
}

/* ------------------------------------------------------------------------------------------------
 * Auth & account
 * ---------------------------------------------------------------------------------------------- */

/** standard = cloud LLMs allowed (with local fallback); local_only = never send document text to a cloud API. */
export type PrivacyMode = 'standard' | 'local_only';

export interface UserDTO {
  id: string;
  email: string;
  name: string;
  privacyMode: PrivacyMode;
  createdAt: ISODate;
}

export interface SignupRequest {
  name: string;
  email: string;
  /** min 8 chars */
  password: string;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface UpdateMeRequest {
  name?: string;
  privacyMode?: PrivacyMode;
}

/** DELETE /api/auth/me — permanently deletes the account and every byte derived from it. */
export interface DeleteAccountRequest {
  confirm: 'DELETE';
}

/* ------------------------------------------------------------------------------------------------
 * Documents & versions
 * ---------------------------------------------------------------------------------------------- */

export type FileKind = 'pdf' | 'docx' | 'txt' | 'md' | 'csv' | 'xlsx';

export type VersionStatus =
  | 'uploading' // parts still arriving
  | 'queued' // upload complete, waiting for the ingestion worker
  | 'processing' // being parsed / embedded
  | 'ready' // searchable — only the document's CURRENT version is ever searchable
  | 'failed' // could not be processed; see `error`
  | 'superseded'; // replaced by a newer version; its search index has been purged

export type ProcessingStage =
  | 'queued'
  | 'parsing'
  | 'ocr'
  | 'chunking'
  | 'embedding'
  | 'summarizing'
  | 'finalizing';

export type DocumentWarningCode =
  | 'scanned_pages_ocr' // some pages had no text layer and were OCR'd (may contain recognition errors)
  | 'scanned_pages_unreadable' // some pages had no text layer and could not be read
  | 'possible_prompt_injection' // text that looks like instructions aimed at an AI assistant
  | 'low_text' // very little extractable text overall
  | 'tables_detected' // informational: N tables were detected and preserved
  | 'truncated'; // document exceeded processing limits and was cut off

export interface DocumentWarning {
  code: DocumentWarningCode;
  message: string;
  pages?: number[];
}

export interface DocumentOverview {
  /** 2–3 sentence plain-language summary. */
  summary: string;
  /** e.g. "Contract", "Policy", "Manual", "Report", "Spreadsheet", "Other". */
  docType: string;
  keyPoints: string[];
  /** Questions this document can answer — shown as one-tap chips. */
  suggestedQuestions: string[];
  /** Model label that produced it, or 'extractive' when no LLM was available. */
  generatedBy: string;
}

export interface VersionDTO {
  id: string;
  documentId: string;
  versionNumber: number;
  filename: string;
  fileKind: FileKind;
  mimeType: string;
  sizeBytes: number;
  status: VersionStatus;
  stage: ProcessingStage | null;
  /** 0..1 within the current stage pipeline (monotonic for a given version). */
  progress: number;
  /** User-friendly failure reason when status = 'failed'. */
  error: string | null;
  pageCount: number | null;
  chunkCount: number | null;
  /**
   * The passage size and overlap this version was split with (the user's search settings at the
   * time it was processed). null until it has been split, and for versions processed before the
   * sizes were recorded.
   */
  chunking: VersionChunkingDTO | null;
  warnings: DocumentWarning[];
  createdAt: ISODate;
  processedAt: ISODate | null;
  supersededAt: ISODate | null;
}

export interface VersionChunkingDTO {
  chunkTokens: number;
  chunkOverlapTokens: number;
}

export interface DocumentDTO {
  id: string;
  title: string;
  createdAt: ISODate;
  updatedAt: ISODate;
  /** The version answers come from (status 'ready'), or null if none is ready yet. */
  current: VersionDTO | null;
  /** Newest version that is not ready yet (uploading/queued/processing/failed), if any. */
  pending: VersionDTO | null;
  versionCount: number;
}

export interface DocumentDetailDTO extends DocumentDTO {
  overview: DocumentOverview | null;
  /** All versions, newest first. */
  versions: VersionDTO[];
}

/** POST /api/documents/match — called before uploading to detect duplicates / likely new versions. */
export interface MatchDocumentRequest {
  filename: string;
  /** hex SHA-256 of the file bytes, computed in the browser */
  sha256: string;
  sizeBytes: number;
}

export interface MatchDocumentResponse {
  /** Exact same bytes already uploaded (any version of any document). */
  duplicate: DocumentDTO | null;
  /** A document whose name suggests this file is a newer version of it. */
  versionCandidate: DocumentDTO | null;
}

/*
 * POST /api/documents/:id/reprocess -> DocumentDTO
 * Splits the current version's file again with the user's current search settings, as a new
 * version of the same document (nothing is uploaded; uploading the identical file again is
 * rejected as a duplicate). Answers keep coming from the current version until the new one is
 * ready. 409 `conflict` while a version of the document is still being processed, or when no
 * version is ready yet.
 */

/* ------------------------------------------------------------------------------------------------
 * Uploads (chunked, so they work behind 4.5 MB serverless body limits)
 *   1. POST   /api/uploads                         -> CreateUploadResponse
 *   2. PUT    /api/uploads/:uploadId/parts/:partNo (application/octet-stream, partNo starts at 0)
 *   3. POST   /api/uploads/:uploadId/complete      -> CompleteUploadResponse
 *      DELETE /api/uploads/:uploadId               (abort)
 * ---------------------------------------------------------------------------------------------- */

export interface CreateUploadRequest {
  filename: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  /** Upload as a new version of this existing document. */
  documentId?: string;
}

export interface CreateUploadResponse {
  /** Equals the new version's id. */
  uploadId: string;
  documentId: string;
  versionNumber: number;
  /** Bytes per part; the client must split the file into ceil(size/partSize) parts. */
  partSize: number;
  totalParts: number;
}

export interface CompleteUploadResponse {
  document: DocumentDTO;
}

/* ------------------------------------------------------------------------------------------------
 * Conversations & messages
 * ---------------------------------------------------------------------------------------------- */

export type AnswerStatus =
  | 'verified' // every factual sentence is cited and passed the checks
  | 'partial' // answered, but some sentences failed a check (see verification.flagged)
  | 'unverified' // the model answered without usable citations — treat with caution
  | 'not_found' // the documents don't contain the answer; nothing was made up
  | 'passages_only'; // no AI model was reachable; showing the most relevant passages instead

export type MessageRole = 'user' | 'assistant';

export type MessageStatus =
  | 'streaming'
  | 'complete'
  | 'error'
  | 'stopped' // user pressed stop; content is partial
  | 'redacted'; // a document it relied on was deleted; content and citations were purged

/**
 * Every way an answer can be produced. 'extractive' = no LLM, relevant passages only.
 * 'browser' = a model running in the user's own browser wrote it from the passages the server
 * found (see "The model in the user's browser" below); the server still verified it.
 */
export type ProviderId = 'anthropic' | 'openai' | 'xai' | 'groq' | 'ollama' | 'browser' | 'extractive';

/** Providers that call a cloud API and accept a bring-your-own key. */
export type CloudProviderId = 'anthropic' | 'openai' | 'xai' | 'groq';

/** Providers that generate text (everything except the extractive fallback). */
export type LlmProviderId = 'anthropic' | 'openai' | 'xai' | 'groq' | 'ollama';

export interface CitationDTO {
  /** The [n] marker used in the answer text. */
  marker: number;
  documentId: string | null;
  versionId: string | null;
  documentTitle: string;
  versionNumber: number;
  /** false when the document has been updated since this answer was written. */
  isCurrentVersion: boolean;
  pageStart: number | null;
  pageEnd: number | null;
  /** e.g. "4. Termination > 4.2 Notice period" */
  sectionPath: string | null;
  /** The passage text shown to the model (markdown; tables are markdown tables). */
  snippet: string;
  kind: 'text' | 'table';
  /** Retrieval relevance 0..1 (higher is better), if known. */
  score: number | null;
}

export type SentenceFlag =
  | 'uncited' // factual sentence with no citation
  | 'invalid_citation' // cites a source number that doesn't exist
  | 'number_not_in_source' // contains a figure not found in the cited source(s)
  | 'weak_support'; // the cited source doesn't appear to support the sentence

export interface SentenceCheck {
  text: string;
  markers: number[];
  flags: SentenceFlag[];
  /** Short human explanation, e.g. "“$5,000” does not appear in source [2]". */
  detail?: string;
}

export interface VerificationDTO {
  status: AnswerStatus;
  checkedSentences: number;
  /** Only sentences with at least one flag. */
  flagged: SentenceCheck[];
  notes: string[];
}

export interface MessageDTO {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  createdAt: ISODate;
  /* ---- assistant messages only (null / [] for user messages) ---- */
  answerStatus: AnswerStatus | null;
  provider: ProviderId | null;
  /** Human label of the model, e.g. "Claude Opus 5.5", "qwen2.5:3b (local)". */
  model: string | null;
  /** Set when a backup provider answered, e.g. "Claude was unavailable (rate limited)". */
  fallbackReason: string | null;
  citations: CitationDTO[];
  verification: VerificationDTO | null;
}

export interface ConversationDTO {
  id: string;
  title: string;
  /** null = search all documents; otherwise only these documents. */
  documentIds: string[] | null;
  createdAt: ISODate;
  updatedAt: ISODate;
}

export interface ConversationDetailDTO {
  conversation: ConversationDTO;
  messages: MessageDTO[];
}

export interface CreateConversationRequest {
  documentIds?: string[] | null;
  title?: string;
}

export interface UpdateConversationRequest {
  title?: string;
  documentIds?: string[] | null;
}

/**
 * POST /api/conversations/:id/messages — responds with a Server-Sent Events stream.
 * Each SSE frame is `data: <JSON ChatStreamEvent>\n\n`; lines starting with ':' are keep-alives.
 */
export interface SendMessageRequest {
  content: string;
  /** Client-generated id (uuid) — makes retries idempotent. */
  clientId: string;
  /** Optional per-message scope override; defaults to the conversation's scope. */
  documentIds?: string[] | null;
}

export type ChatStage = 'understanding' | 'searching' | 'reading' | 'generating' | 'verifying';

export type ChatStreamEvent =
  /** The persisted user message (first event). */
  | { type: 'user_message'; message: MessageDTO }
  /** Progress for the status line ("Searching your documents…"). */
  | { type: 'status'; stage: ChatStage; detail?: string }
  /** Numbered sources given to the model; markers in later deltas refer to these. */
  | { type: 'sources'; sources: CitationDTO[] }
  /** Which provider/model is now writing the answer. */
  | { type: 'provider'; provider: ProviderId; model: string }
  /** Incremental answer text. */
  | { type: 'delta'; text: string }
  /** Discard the partial answer text received so far (provider failed mid-stream). */
  | { type: 'reset'; reason: string }
  /** A backup provider took over. */
  | { type: 'fallback'; from: string; to: string; reason: string }
  /** The persisted assistant message, with citations and verification. Last event on success. */
  | { type: 'final'; message: MessageDTO }
  /** Terminal error (the stream ends after this). */
  | { type: 'error'; code: ApiErrorCode | 'all_providers_failed'; message: string };

/* ------------------------------------------------------------------------------------------------
 * The model in the user's browser
 *   GET  /api/conversations/:id/messages/:messageId/browser-prompt  -> BrowserPromptDTO
 *   POST /api/conversations/:id/messages/:messageId/browser-answer  BrowserAnswerRequest -> BrowserAnswerResponse
 *
 * When no AI model on the server could answer, the answer is "passages only". A small model the
 * user installed in their browser can then write an answer from those same passages, on their own
 * device. The server builds the prompt (so documents stay delimited as untrusted data) and checks
 * what comes back like any other answer, plus a quotes-only rule. Both routes answer 409 `conflict` unless the
 * message is a complete "passages only" answer, and 404 for anyone else's message.
 * ---------------------------------------------------------------------------------------------- */

export interface BrowserPromptDTO {
  system: string;
  /** The user turn: numbered sources, then the question. */
  prompt: string;
  /** Upper bound for the answer length. */
  maxNewTokens: number;
}

export interface BrowserAnswerRequest {
  /** What the browser model wrote (at most 6,000 characters). */
  text: string;
  /** Label shown under the answer, e.g. "Qwen2.5 0.5B (in your browser)". Letters, digits, spaces and . : ( ) / - only; at most 80 characters. */
  model: string;
}

export interface BrowserAnswerResponse {
  /**
   * true: the answer passed the checks and replaced the passages. The model in the browser is tiny,
   * so it may only quote: every sentence has to be in the passage it cites, word for word.
   * false: it had no usable citations, gave a figure that is not in the passage it cited, changed
   * the wording, or said the passages don't answer the question, so the "passages only" answer was
   * kept.
   */
  accepted: boolean;
  /** The message as it is stored now. */
  message: MessageDTO;
  /** Plain-language reason when not accepted. */
  reason: string | null;
}

/* ------------------------------------------------------------------------------------------------
 * System status & local model management
 * ---------------------------------------------------------------------------------------------- */

export type ProviderState =
  | 'ready'
  | 'not_configured' // no API key / local model not installed
  | 'unavailable' // last attempts failed
  | 'cooling_down' // circuit breaker open after repeated failures
  | 'disabled_by_privacy'; // user is in local_only privacy mode

export interface ProviderStatusDTO {
  id: ProviderId;
  label: string;
  model: string;
  state: ProviderState;
  detail: string | null;
  role: 'primary' | 'backup' | 'local' | 'last_resort';
  /** Whose key this provider uses for the current user; null for keyless providers (ollama, extractive). */
  keySource: 'user' | 'server' | null;
}

export interface LocalModelOption {
  /** Ollama tag, e.g. "qwen2.5:3b" */
  name: string;
  label: string;
  sizeLabel: string;
  description: string;
  recommended: boolean;
}

export interface LocalLlmDTO {
  /** false on deployments that can't run a local model (e.g. Vercel). */
  enabled: boolean;
  /** Ollama server reachable. */
  reachable: boolean;
  activeModel: string;
  installedModels: string[];
  options: LocalModelOption[];
  allowInstall: boolean;
}

export interface SystemStatusDTO {
  deployment: 'docker' | 'vercel' | 'local';
  providers: ProviderStatusDTO[];
  localLlm: LocalLlmDTO;
  embeddings: { provider: 'local' | 'openai'; model: string; ready: boolean };
  reranker: { enabled: boolean; model: string; ready: boolean };
  ocr: { enabled: boolean };
  limits: { maxUploadMb: number; allowedKinds: FileKind[] };
}

/** POST /api/system/local-model/pull — SSE stream of PullEvent frames. */
export interface PullModelRequest {
  model: string;
}

export type PullEvent =
  | { type: 'progress'; status: string; completed: number | null; total: number | null }
  | { type: 'done'; model: string }
  | { type: 'error'; message: string };

/** POST /api/system/local-model/active */
export interface SetActiveLocalModelRequest {
  model: string;
}

/* ------------------------------------------------------------------------------------------------
 * Per-user AI settings — bring your own keys (BYOK) and provider order
 *   GET    /api/settings/ai                               -> AiSettingsDTO
 *   PUT    /api/settings/ai/providers/:provider           SaveProviderKeyRequest -> ProviderKeyDTO (key is tested first)
 *   POST   /api/settings/ai/providers/:provider/test      TestProviderKeyRequest -> TestProviderKeyResponse
 *   DELETE /api/settings/ai/providers/:provider           -> 204 (removes the user's key and model choice)
 *   PUT    /api/settings/ai/order                         UpdateAiOrderRequest -> AiSettingsDTO
 * Keys are encrypted at rest and never returned — only their last 4 characters.
 * A user's model choice only applies with their own key (server keys always use the server's models).
 * ---------------------------------------------------------------------------------------------- */

export interface ProviderKeyDTO {
  provider: CloudProviderId;
  /** "Anthropic (Claude)", "OpenAI", "xAI (Grok)" */
  label: string;
  hasUserKey: boolean;
  /** Last 4 characters of the user's key, e.g. "…a1B2". */
  last4: string | null;
  /** The user's model choice (applies only with their own key); null = provider default. */
  model: string | null;
  /** Model used when the user has no override. */
  defaultModel: string;
  /** Curated model ids offered in the UI (users may also type any id). */
  suggestedModels: string[];
  /** The server operator configured a key for this provider. */
  serverKeyAvailable: boolean;
  updatedAt: ISODate | null;
}

export interface AiSettingsDTO {
  /** false when the server has no encryption key configured — BYOK UI shows why. */
  byokEnabled: boolean;
  providers: ProviderKeyDTO[];
  /** Preferred order of generation providers for this user. */
  order: LlmProviderId[];
}

export interface SaveProviderKeyRequest {
  /** New key. Omit to keep the existing key and only change the model. */
  apiKey?: string;
  model?: string | null;
}

export interface TestProviderKeyRequest {
  /** Test this key; omit to test the saved key (or the server key if none). */
  apiKey?: string;
  model?: string | null;
}

export interface TestProviderKeyResponse {
  ok: boolean;
  /** e.g. "Key works — claude-opus-5-5 replied." or "Invalid API key." */
  message: string;
  model: string;
}

export interface UpdateAiOrderRequest {
  order: LlmProviderId[];
}

/* ------------------------------------------------------------------------------------------------
 * Per-user search settings — the few retrieval variables a user may tune (Settings → Advanced)
 *   GET    /api/settings/rag    -> RagSettingsDTO
 *   PUT    /api/settings/rag    UpdateRagSettingsRequest -> RagSettingsDTO
 *   DELETE /api/settings/rag    -> 204 (back to the defaults)
 * Sizes are in estimated tokens (about four characters each). Passage size and overlap are used
 * when a document is processed, so they apply to uploads from then on; the other two apply to
 * the next question. The "not in your documents" threshold is deliberately not adjustable.
 * ---------------------------------------------------------------------------------------------- */

export interface RagSettingsValues {
  /** Target size of a passage ("chunk size"). */
  chunkTokens: number;
  /** Prose repeated from the end of one passage at the start of the next ("overlap"). */
  chunkOverlapTokens: number;
  /** Passages the AI reads for each question ("top k"). */
  passagesPerAnswer: number;
  /** Candidate passages compared in detail (reranked) before the best are kept. */
  searchDepth: number;
}

export type RagSettingKey = keyof RagSettingsValues;

export interface RagSettingLimit {
  min: number;
  max: number;
  step: number;
}

export interface RagSettingsDTO {
  values: RagSettingsValues;
  defaults: RagSettingsValues;
  limits: Record<RagSettingKey, RagSettingLimit>;
  /** Overlap may be at most this share of the passage size (0.5 = half). */
  maxOverlapShare: number;
  /** false = the defaults are in use. */
  customized: boolean;
}

/** All four values are required; each must be a whole number inside its limits. */
export type UpdateRagSettingsRequest = RagSettingsValues;
