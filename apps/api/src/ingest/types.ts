import type { DocumentOverview, DocumentWarningCode, FileKind } from '@docschat/shared';
import type { ChainOptions, LlmChain } from '../llm/types.js';

/* ================================================================================================
 * Ingestion contracts
 *
 *   bytes ──detectFileKind──▶ FileKind ──parseDocument──▶ ParsedDocument ──chunkDocument──▶ ChunkDraft[]
 *                                                                    └─detectPromptInjection (per chunk)
 *
 * Parsers are pure functions of the input bytes (no DB, no network). They must never throw raw
 * library errors for bad input — throw ParseError with a user-friendly message instead.
 * ============================================================================================== */

export type { FileKind };

interface BlockBase {
  /** 1-based page number for paged formats (PDF); null for DOCX/TXT/MD/CSV/XLSX. */
  page: number | null;
}

export interface HeadingBlock extends BlockBase {
  type: 'heading';
  /** 1 = top level. */
  level: number;
  text: string;
}

export interface ParagraphBlock extends BlockBase {
  type: 'paragraph';
  text: string;
  /** Text came from OCR of a scanned page (may contain recognition errors). */
  ocr?: boolean;
}

export interface ListBlock extends BlockBase {
  type: 'list';
  ordered: boolean;
  items: string[];
  ocr?: boolean;
}

export interface TableBlock extends BlockBase {
  type: 'table';
  /** Column headers if detected (first row of the table), else null. */
  header: string[] | null;
  /** Body rows; every row has the same number of cells as `header` (pad with ''). */
  rows: string[][];
  /** e.g. "Table 3: Fee schedule", sheet name for spreadsheets. */
  caption?: string;
  /** Last page the table spans (tables can cross pages). */
  pageEnd?: number | null;
  ocr?: boolean;
}

export type ParsedBlock = HeadingBlock | ParagraphBlock | ListBlock | TableBlock;

export interface ParseWarning {
  code: DocumentWarningCode;
  message: string;
  pages?: number[];
}

export interface ParsedDocument {
  /** From document metadata, else the first top-level heading, else null (caller falls back to filename). */
  title: string | null;
  pageCount: number | null;
  /** Reading order. Repeated page headers/footers and page numbers are already removed. */
  blocks: ParsedBlock[];
  warnings: ParseWarning[];
  stats: {
    tables: number;
    ocrPages: number[];
    unreadablePages: number[];
    chars: number;
  };
}

export interface ParseOptions {
  filename: string;
  ocr: {
    enabled: boolean;
    /** Cap on how many scanned pages we OCR (it is slow); the rest are reported unreadable. */
    maxPages: number;
  };
  /** fraction in [0,1] of parsing work done. */
  onProgress?: (fraction: number, stage: 'parsing' | 'ocr') => void;
  signal?: AbortSignal;
}

/** Thrown for bad input. `userMessage` is shown in the UI as the document's error. */
export class ParseError extends Error {
  constructor(
    readonly userMessage: string,
    /** false = transient (worth retrying), true = the file itself is the problem. */
    readonly permanent: boolean = true,
    options?: { cause?: unknown },
  ) {
    super(userMessage, options);
    this.name = 'ParseError';
  }
}

/* ------------------------------------------------------------------------------------------------
 * Chunking
 * ---------------------------------------------------------------------------------------------- */

export interface ChunkDraft {
  /** 0-based position in the document. */
  index: number;
  kind: 'text' | 'table';
  /** Heading trail, e.g. "4. Termination > 4.2 Notice". '' when none. */
  sectionPath: string;
  pageStart: number | null;
  pageEnd: number | null;
  /** What the model and the UI see (markdown; tables as GitHub-flavoured markdown tables). */
  content: string;
  /** What gets embedded: content prefixed with document title + section path for context. */
  embedText: string;
  tokenCount: number;
  flags: { suspicious?: boolean; ocr?: boolean };
}

export interface ChunkOptions {
  docTitle: string;
  /** Soft target size (default 380 tokens). */
  targetTokens?: number;
  /** Hard maximum (default 600 tokens). */
  maxTokens?: number;
  /** Prose overlap carried into the next chunk of the same section (default 50 tokens). */
  overlapTokens?: number;
}

export interface InjectionFinding {
  /** Short pattern label, e.g. "ignore-previous-instructions". */
  pattern: string;
  /** ≤160 chars around the match, for the document's warning. */
  excerpt: string;
}

/* ------------------------------------------------------------------------------------------------
 * Function contracts — exact module paths and export names other modules import.
 *   src/ingest/detect.ts     export function detectFileKind(...)        : DetectFileKindFn
 *   src/ingest/parse.ts      export async function parseDocument(...)   : ParseDocumentFn
 *   src/ingest/chunker.ts    export function chunkDocument(...)         : ChunkDocumentFn
 *                            export function estimateTokens(text: string): number
 *   src/ingest/injection.ts  export function detectPromptInjection(...) : DetectInjectionFn
 *   src/ingest/overview.ts   export async function buildOverview(...)   : BuildOverviewFn
 *                            export function extractiveOverview(...)    : ExtractiveOverviewFn
 * ---------------------------------------------------------------------------------------------- */

export type DetectFileKindFn = (buf: Buffer, filename: string) => FileKind | null;
export type ParseDocumentFn = (buf: Buffer, kind: FileKind, opts: ParseOptions) => Promise<ParsedDocument>;
export type ChunkDocumentFn = (doc: ParsedDocument, opts: ChunkOptions) => ChunkDraft[];
export type DetectInjectionFn = (text: string) => InjectionFinding[];
export type BuildOverviewFn = (input: {
  title: string;
  chunks: ChunkDraft[];
  chain: LlmChain;
  /** The document owner's privacy mode / own keys / provider order. */
  llm: Omit<ChainOptions, 'signal'>;
  signal?: AbortSignal;
}) => Promise<DocumentOverview>;
export type ExtractiveOverviewFn = (title: string, chunks: ChunkDraft[]) => DocumentOverview;
