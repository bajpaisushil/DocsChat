import type {
  AnswerStatus,
  CitationDTO,
  ConversationDTO,
  DocumentDTO,
  DocumentOverview,
  DocumentWarning,
  FileKind,
  MessageDTO,
  MessageRole,
  MessageStatus,
  ProcessingStage,
  ProviderId,
  VerificationDTO,
  VersionDTO,
  VersionStatus,
} from '@docschat/shared';

/* ------------------------------------------------------------------------------------------------
 * Row shapes (snake_case, as pg returns them) and their mapping to the HTTP contract.
 * ---------------------------------------------------------------------------------------------- */

export const VERSION_COLUMNS = `v.id, v.document_id, v.version_number, v.filename, v.file_kind, v.mime_type,
  v.size_bytes, v.status, v.stage, v.progress, v.error, v.page_count, v.chunk_count, v.warnings,
  v.chunk_tokens, v.chunk_overlap_tokens, v.created_at, v.processed_at, v.superseded_at`;

export interface VersionRow {
  id: string;
  document_id: string;
  version_number: number;
  filename: string;
  file_kind: FileKind;
  mime_type: string;
  size_bytes: number;
  status: VersionStatus;
  stage: string | null;
  progress: number;
  error: string | null;
  page_count: number | null;
  chunk_count: number | null;
  warnings: unknown;
  /** The passage size and overlap this version was split with (null: not split yet, or not recorded). */
  chunk_tokens: number | null;
  chunk_overlap_tokens: number | null;
  created_at: Date;
  processed_at: Date | null;
  superseded_at: Date | null;
}

export interface DocumentRow {
  id: string;
  title: string;
  current_version_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const STAGES: readonly ProcessingStage[] = [
  'queued',
  'parsing',
  'ocr',
  'chunking',
  'embedding',
  'summarizing',
  'finalizing',
];

function toStage(stage: string | null): ProcessingStage | null {
  return STAGES.find((s) => s === stage) ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toWarnings(value: unknown): DocumentWarning[] {
  if (!Array.isArray(value)) return [];
  const out: DocumentWarning[] = [];
  for (const item of value as unknown[]) {
    if (!isRecord(item) || typeof item.code !== 'string' || typeof item.message !== 'string') continue;
    const warning: DocumentWarning = { code: item.code as DocumentWarning['code'], message: item.message };
    if (Array.isArray(item.pages)) warning.pages = (item.pages as unknown[]).filter((p): p is number => typeof p === 'number');
    out.push(warning);
  }
  return out;
}

export function toOverview(value: unknown): DocumentOverview | null {
  if (!isRecord(value) || typeof value.summary !== 'string') return null;
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? (v as unknown[]).filter((s): s is string => typeof s === 'string') : [];
  return {
    summary: value.summary,
    docType: typeof value.docType === 'string' ? value.docType : 'Other',
    keyPoints: strings(value.keyPoints),
    suggestedQuestions: strings(value.suggestedQuestions),
    generatedBy: typeof value.generatedBy === 'string' ? value.generatedBy : 'extractive',
  };
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export function toVersionDTO(row: VersionRow): VersionDTO {
  return {
    id: row.id,
    documentId: row.document_id,
    versionNumber: row.version_number,
    filename: row.filename,
    fileKind: row.file_kind,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    status: row.status,
    stage: toStage(row.stage),
    progress: Math.max(0, Math.min(1, row.progress)),
    error: row.error,
    pageCount: row.page_count,
    chunkCount: row.chunk_count,
    chunking:
      row.chunk_tokens === null || row.chunk_overlap_tokens === null
        ? null
        : { chunkTokens: row.chunk_tokens, chunkOverlapTokens: row.chunk_overlap_tokens },
    warnings: toWarnings(row.warnings),
    createdAt: row.created_at.toISOString(),
    processedAt: iso(row.processed_at),
    supersededAt: iso(row.superseded_at),
  };
}

const PENDING_STATUSES: ReadonlySet<VersionStatus> = new Set(['uploading', 'queued', 'processing', 'failed']);

/**
 * `versions` = this document's versions, any order. `current` is the version answers come from;
 * `pending` is the newest version newer than it that is not ready yet.
 */
export function toDocumentDTO(doc: DocumentRow, versions: VersionRow[]): DocumentDTO {
  const sorted = [...versions].sort((a, b) => b.version_number - a.version_number);
  const current = sorted.find((v) => v.id === doc.current_version_id) ?? null;
  const pending =
    sorted.find(
      (v) => PENDING_STATUSES.has(v.status) && (!current || v.version_number > current.version_number),
    ) ?? null;
  return {
    id: doc.id,
    title: doc.title,
    createdAt: doc.created_at.toISOString(),
    updatedAt: doc.updated_at.toISOString(),
    current: current ? toVersionDTO(current) : null,
    pending: pending ? toVersionDTO(pending) : null,
    versionCount: versions.length,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Conversations & messages
 * ---------------------------------------------------------------------------------------------- */

export interface ConversationRow {
  id: string;
  title: string;
  document_ids: string[] | null;
  created_at: Date;
  updated_at: Date;
}

export function toConversationDTO(row: ConversationRow): ConversationDTO {
  return {
    id: row.id,
    title: row.title,
    documentIds: row.document_ids,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export const MESSAGE_COLUMNS = `m.id, m.conversation_id, m.role, m.content, m.status, m.reply_to, m.client_id,
  m.answer_status, m.provider, m.model, m.fallback_reason, m.verification, m.created_at`;

export interface MessageRow {
  id: string;
  conversation_id: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  reply_to: string | null;
  client_id: string | null;
  answer_status: AnswerStatus | null;
  provider: string | null;
  model: string | null;
  fallback_reason: string | null;
  verification: unknown;
  created_at: Date;
}

export const CITATION_COLUMNS = `c.message_id, c.marker, c.document_id, c.version_id, c.document_title,
  c.version_number, c.page_start, c.page_end, c.section_path, c.kind, c.snippet, c.score,
  (d.current_version_id IS NOT NULL AND d.current_version_id = c.version_id) AS is_current`;

export interface CitationRow {
  message_id: string;
  marker: number;
  document_id: string | null;
  version_id: string | null;
  document_title: string;
  version_number: number;
  page_start: number | null;
  page_end: number | null;
  section_path: string | null;
  kind: 'text' | 'table';
  snippet: string;
  score: number | null;
  is_current: boolean;
}

export function toCitationDTO(row: CitationRow): CitationDTO {
  return {
    marker: row.marker,
    documentId: row.document_id,
    versionId: row.version_id,
    documentTitle: row.document_title,
    versionNumber: row.version_number,
    isCurrentVersion: row.is_current,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    sectionPath: row.section_path || null,
    snippet: row.snippet,
    kind: row.kind,
    score: row.score,
  };
}

const PROVIDERS: readonly ProviderId[] = ['anthropic', 'openai', 'xai', 'groq', 'ollama', 'browser', 'extractive'];

function toVerification(value: unknown): VerificationDTO | null {
  if (!isRecord(value) || typeof value.status !== 'string') return null;
  return value as unknown as VerificationDTO;
}

export function toMessageDTO(row: MessageRow, citations: CitationRow[]): MessageDTO {
  const isAssistant = row.role === 'assistant';
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    answerStatus: isAssistant ? row.answer_status : null,
    provider: isAssistant ? (PROVIDERS.find((p) => p === row.provider) ?? null) : null,
    model: isAssistant ? row.model : null,
    fallbackReason: isAssistant ? row.fallback_reason : null,
    citations: isAssistant ? citations.map(toCitationDTO).sort((a, b) => a.marker - b.marker) : [],
    verification: isAssistant ? toVerification(row.verification) : null,
  };
}
