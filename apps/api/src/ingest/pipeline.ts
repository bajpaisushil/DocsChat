import type { DocumentOverview, DocumentWarning, FileKind, PrivacyMode, VersionStatus } from '@docschat/shared';
import { config } from '../config.js';
import { systemDb, withTenant, type TenantTx } from '../db/pool.js';
import type { PipelineDeps } from '../deps-types.js';
import { IngestionCancelled, IngestionInterrupted } from '../jobs/errors.js';
import { stripExtension } from '../lib/names.js';
import { logger } from '../logger.js';
import { toPgVector } from '../ml/types.js';
import { loadUserLlmOptions } from '../settings/ai-settings.js';
import { chunkOptionsFor, loadRagValues } from '../settings/rag-settings.js';
import { ParseError, type ChunkDraft, type ParsedDocument } from './types.js';

/**
 * Ingestion pipeline (SPEC §2.3): parse → chunk → embed → summarise → finalise.
 *
 * Resumable: chunks are written once (embedding NULL); a re-run skips parsing when they exist and
 * embeds only rows that still lack a vector. Every write is a short withTenant transaction; no
 * transaction is held across parsing, embedding or an LLM call. If the version row disappears
 * (user deleted it) the run ends as cancelled, never as a failure.
 */

export interface IngestJob {
  id: string;
  user_id: string;
  version_id: string;
  attempts: number;
  max_attempts: number;
}

export interface PipelineContext extends PipelineDeps {
  /** Stop between batches (shutdown, serverless deadline, lost job lock). */
  signal?: AbortSignal;
}

export type IngestionOutcome = 'ready' | 'superseded' | 'skipped';

export const EMBED_BATCH_SIZE = 32;
const CHUNK_INSERT_BATCH = 500;
const OVERVIEW_TIMEOUT_MS = 120_000;
const LOW_TEXT_CHARS = 200;
const P = { parsed: 0.35, chunked: 0.4, embedded: 0.9, summarized: 0.97 } as const;

const GENERIC_TITLES = /^(untitled|document\d*|microsoft word|title|draft|new document|slide \d+|page \d+|none|unknown)\b/i;
const NO_TEXT_MESSAGE = "We couldn't find any text in this document. If it's a scan, OCR could not read it.";

interface VersionState {
  id: string;
  document_id: string;
  version_number: number;
  filename: string;
  file_kind: FileKind;
  status: VersionStatus;
  embedding_model: string | null;
  doc_title: string;
  current_version_id: string | null;
  chunk_rows: number;
}

function checkSignal(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new IngestionInterrupted();
}

const clamp01 = (x: number) => (Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0);

/** A parsed title worth showing instead of the filename. */
export function chooseTitle(parsedTitle: string | null, filename: string): string {
  const fallback = stripExtension(filename).trim() || filename;
  const t = parsedTitle?.replace(/\s+/g, ' ').trim() ?? '';
  if (t.length < 3 || t.length > 150) return fallback;
  if (!/\p{L}{2,}/u.test(t)) return fallback;
  if (GENERIC_TITLES.test(t)) return fallback;
  if (/\.(pdf|docx?|xlsx?|txt|md|csv)$/i.test(t)) return fallback;
  return t;
}

/** `Document: <title>\nSection: <path>\n\n<content>` (SPEC §2.5), used when resuming. */
export function buildEmbedText(title: string, sectionPath: string, content: string): string {
  return `Document: ${title}\nSection: ${sectionPath}\n\n${content}`;
}

function pageList(pages: Iterable<number>): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const shown = sorted.slice(0, 12).join(', ');
  return sorted.length > 12 ? `${shown} and ${sorted.length - 12} more` : shown;
}

export interface InjectionSummary {
  chunks: number;
  pages: number[];
  excerpt: string | null;
}

/** Version warnings: the parser's own plus OCR/unreadable/tables/injection/low-text facts. */
export function buildWarnings(parsed: ParsedDocument, injection: InjectionSummary): DocumentWarning[] {
  const out = new Map<string, DocumentWarning>();
  for (const w of parsed.warnings) {
    if (!out.has(w.code)) out.set(w.code, { code: w.code, message: w.message, ...(w.pages ? { pages: w.pages } : {}) });
  }
  const { ocrPages, unreadablePages, tables, chars } = parsed.stats;
  if (ocrPages.length && !out.has('scanned_pages_ocr')) {
    out.set('scanned_pages_ocr', {
      code: 'scanned_pages_ocr',
      message: `Page${ocrPages.length > 1 ? 's' : ''} ${pageList(ocrPages)} had no text layer and ${ocrPages.length > 1 ? 'were' : 'was'} read with OCR, so small recognition errors are possible.`,
      pages: ocrPages,
    });
  }
  if (unreadablePages.length && !out.has('scanned_pages_unreadable')) {
    out.set('scanned_pages_unreadable', {
      code: 'scanned_pages_unreadable',
      message: `Page${unreadablePages.length > 1 ? 's' : ''} ${pageList(unreadablePages)} ${unreadablePages.length > 1 ? 'are' : 'is'} a scanned image we couldn't read. Questions about ${unreadablePages.length > 1 ? 'them' : 'it'} can't be answered.`,
      pages: unreadablePages,
    });
  }
  if (tables > 0 && !out.has('tables_detected')) {
    out.set('tables_detected', {
      code: 'tables_detected',
      message: `Found ${tables} table${tables > 1 ? 's' : ''}. They are kept intact, so you can ask about specific rows and figures.`,
    });
  }
  if (injection.chunks > 0 && !out.has('possible_prompt_injection')) {
    const where = injection.pages.length ? ` (page${injection.pages.length > 1 ? 's' : ''} ${pageList(injection.pages)})` : '';
    const example = injection.excerpt ? ` For example: “${injection.excerpt}”.` : '';
    out.set('possible_prompt_injection', {
      code: 'possible_prompt_injection',
      message: `Some text in this document looks like instructions aimed at an AI assistant${where}. DocsChat treats it as plain document text and never follows it.${example}`,
      ...(injection.pages.length ? { pages: injection.pages } : {}),
    });
  }
  if (chars < LOW_TEXT_CHARS && !out.has('low_text')) {
    out.set('low_text', {
      code: 'low_text',
      message: 'Very little text could be extracted from this file, so answers about it may be limited.',
    });
  }
  return [...out.values()];
}

async function loadVersion(userId: string, versionId: string): Promise<VersionState> {
  const row = await withTenant(userId, async (tx) => {
    const { rows } = await tx.query<VersionState>(
      `SELECT v.id, v.document_id, v.version_number, v.filename, v.file_kind, v.status, v.embedding_model,
              d.title AS doc_title, d.current_version_id,
              (SELECT count(*)::int FROM chunks c WHERE c.version_id = v.id) AS chunk_rows
         FROM document_versions v JOIN documents d ON d.id = v.document_id
        WHERE v.id = $1`,
      [versionId],
    );
    return rows[0];
  });
  if (!row) throw new IngestionCancelled();
  return row;
}

async function updateStage(tx: TenantTx, versionId: string, stage: string, progress: number): Promise<void> {
  const res = await tx.query(
    `UPDATE document_versions SET status = 'processing', stage = $2, progress = GREATEST(progress, $3)
      WHERE id = $1 AND status IN ('queued', 'processing')`,
    [versionId, stage, clamp01(progress)],
  );
  if (!res.rowCount) throw new IngestionCancelled();
}

function setStage(userId: string, versionId: string, stage: string, progress: number): Promise<void> {
  return withTenant(userId, (tx) => updateStage(tx, versionId, stage, progress));
}

/** Parse progress arrives synchronously and often; write it at most every 400 ms, in order. */
function progressReporter(userId: string, versionId: string) {
  let lastStage = '';
  let lastProgress = -1;
  let lastAt = 0;
  let pending: Promise<void> = Promise.resolve();
  let cancelled = false;
  return {
    report(stage: 'parsing' | 'ocr', progress: number) {
      const now = Date.now();
      const stageChanged = stage !== lastStage;
      if (!stageChanged && (now - lastAt < 400 || progress - lastProgress < 0.005)) return;
      lastStage = stage;
      lastProgress = progress;
      lastAt = now;
      pending = pending
        .then(() => setStage(userId, versionId, stage, progress))
        .catch((err: unknown) => {
          if (err instanceof IngestionCancelled) cancelled = true;
        });
    },
    async flush() {
      await pending;
      if (cancelled) throw new IngestionCancelled();
    },
  };
}

async function loadBytes(userId: string, versionId: string): Promise<Buffer> {
  const parts = await withTenant(userId, async (tx) => {
    const { rows } = await tx.query<{ data: Buffer }>(
      'SELECT data FROM file_parts WHERE version_id = $1 ORDER BY part_no',
      [versionId],
    );
    return rows;
  });
  return Buffer.concat(parts.map((p) => p.data));
}

async function insertChunks(tx: TenantTx, userId: string, v: VersionState, drafts: ChunkDraft[]): Promise<void> {
  for (let i = 0; i < drafts.length; i += CHUNK_INSERT_BATCH) {
    const batch = drafts.slice(i, i + CHUNK_INSERT_BATCH);
    await tx.query(
      `INSERT INTO chunks (user_id, document_id, version_id, chunk_index, kind, section_path,
                           page_start, page_end, content, token_count, flags)
       SELECT $1, $2, $3, u.chunk_index, u.kind, u.section_path, u.page_start, u.page_end, u.content,
              u.token_count, u.flags
         FROM unnest($4::int[], $5::text[], $6::text[], $7::int[], $8::int[], $9::text[], $10::int[], $11::jsonb[])
              AS u(chunk_index, kind, section_path, page_start, page_end, content, token_count, flags)
       ON CONFLICT (version_id, chunk_index) DO NOTHING`,
      [
        userId,
        v.document_id,
        v.id,
        batch.map((d) => d.index),
        batch.map((d) => d.kind),
        batch.map((d) => d.sectionPath),
        batch.map((d) => d.pageStart),
        batch.map((d) => d.pageEnd),
        batch.map((d) => d.content),
        batch.map((d) => Math.max(0, Math.round(d.tokenCount))),
        batch.map((d) => JSON.stringify(d.flags ?? {})),
      ],
    );
  }
}

/** parsing/ocr (0–0.35) + chunking (0.35–0.40). Returns the drafts (with embed texts) it stored. */
async function parseAndChunk(ctx: PipelineContext, userId: string, v: VersionState): Promise<ChunkDraft[]> {
  await setStage(userId, v.id, 'parsing', 0);
  const bytes = await loadBytes(userId, v.id);
  if (bytes.length === 0) throw new ParseError('This file is empty.');
  const reporter = progressReporter(userId, v.id);
  const parsed = await ctx.ingest.parseDocument(bytes, v.file_kind, {
    filename: v.filename,
    ocr: { enabled: config.OCR_ENABLED, maxPages: config.OCR_MAX_PAGES },
    onProgress: (fraction, stage) => reporter.report(stage, P.parsed * clamp01(fraction)),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  await reporter.flush();
  checkSignal(ctx.signal);

  await setStage(userId, v.id, 'chunking', P.parsed);
  const isNewDocument = v.current_version_id === null;
  const title = isNewDocument ? chooseTitle(parsed.title, v.filename) : v.doc_title;
  // The owner's passage size and overlap (Settings → Advanced), read as late as possible so a
  // change made while the file was being parsed still counts. Recorded on the version below.
  const sizes = chunkOptionsFor(await loadRagValues(userId));
  const drafts = ctx.ingest.chunkDocument(parsed, { docTitle: title, ...sizes });
  if (drafts.length === 0) throw new ParseError(NO_TEXT_MESSAGE);

  const injection: InjectionSummary = { chunks: 0, pages: [], excerpt: null };
  const flagged = drafts.map((d) => {
    const findings = ctx.ingest.detectPromptInjection(d.content);
    if (findings.length === 0) return d;
    injection.chunks += 1;
    if (d.pageStart !== null) {
      for (let p = d.pageStart; p <= (d.pageEnd ?? d.pageStart) && p < d.pageStart + 50; p++) injection.pages.push(p);
    }
    injection.excerpt ??= findings[0]?.excerpt.slice(0, 160) ?? null;
    return { ...d, flags: { ...d.flags, suspicious: true } };
  });
  injection.pages = [...new Set(injection.pages)].sort((a, b) => a - b);
  const warnings = buildWarnings(parsed, injection);

  await withTenant(userId, async (tx) => {
    const lock = await tx.query(
      `SELECT 1 FROM document_versions WHERE id = $1 AND status IN ('queued', 'processing') FOR UPDATE`,
      [v.id],
    );
    if (!lock.rowCount) throw new IngestionCancelled();
    await insertChunks(tx, userId, v, flagged);
    await tx.query(
      `UPDATE document_versions
          SET page_count = $2, warnings = $3::jsonb, chunk_count = $4, stage = 'chunking',
              progress = GREATEST(progress, $5), chunk_tokens = $6, chunk_overlap_tokens = $7
        WHERE id = $1`,
      [
        v.id,
        parsed.pageCount,
        JSON.stringify(warnings),
        flagged.length,
        P.chunked,
        sizes.targetTokens,
        sizes.overlapTokens,
      ],
    );
    if (isNewDocument) {
      await tx.query('UPDATE documents SET title = $2 WHERE id = $1 AND current_version_id IS NULL', [
        v.document_id,
        title,
      ]);
    }
  });
  return flagged;
}

interface ChunkDbRow {
  id: string;
  chunk_index: number;
  kind: 'text' | 'table';
  section_path: string;
  page_start: number | null;
  page_end: number | null;
  content: string;
  token_count: number;
  flags: { suspicious?: boolean; ocr?: boolean } | null;
}

async function currentTitle(userId: string, documentId: string, fallback: string): Promise<string> {
  return withTenant(userId, async (tx) => {
    const { rows } = await tx.query<{ title: string }>('SELECT title FROM documents WHERE id = $1', [documentId]);
    return rows[0]?.title ?? fallback;
  });
}

/** embedding (0.40–0.90): batches of 32, each written in its own short transaction. */
async function embedChunks(
  ctx: PipelineContext,
  userId: string,
  v: VersionState,
  title: string,
  drafts: ChunkDraft[] | null,
): Promise<void> {
  const embedder = ctx.embedder;
  if (!embedder) return; // embeddings unavailable: keyword-only retrieval for this version
  const embedTextByIndex = new Map((drafts ?? []).map((d) => [d.index, d.embedText]));

  const counts = await withTenant(userId, async (tx) => {
    if (v.embedding_model && v.embedding_model !== embedder.id) {
      // Vectors from different models never mix: start this version's embeddings over.
      await tx.query('UPDATE chunks SET embedding = NULL WHERE version_id = $1', [v.id]);
    }
    const { rows } = await tx.query<{ total: number; done: number }>(
      'SELECT count(*)::int AS total, count(embedding)::int AS done FROM chunks WHERE version_id = $1',
      [v.id],
    );
    await updateStage(tx, v.id, 'embedding', P.chunked);
    await tx.query('UPDATE document_versions SET embedding_model = $2 WHERE id = $1', [v.id, embedder.id]);
    return rows[0] ?? { total: 0, done: 0 };
  });

  let done = counts.done;
  const maxRounds = Math.ceil(counts.total / EMBED_BATCH_SIZE) + 3;
  for (let round = 0; round < maxRounds; round++) {
    checkSignal(ctx.signal);
    const batch = await withTenant(userId, async (tx) => {
      const { rows } = await tx.query<ChunkDbRow>(
        `SELECT id, chunk_index, kind, section_path, page_start, page_end, content, token_count, flags
           FROM chunks WHERE version_id = $1 AND embedding IS NULL ORDER BY chunk_index LIMIT $2`,
        [v.id, EMBED_BATCH_SIZE],
      );
      return rows;
    });
    if (batch.length === 0) return;
    const texts = batch.map(
      (r) => embedTextByIndex.get(r.chunk_index) ?? buildEmbedText(title, r.section_path, r.content),
    );
    const vectors = await embedder.embedDocuments(texts, {
      batchSize: EMBED_BATCH_SIZE,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    if (vectors.length !== texts.length) throw new Error('The embedder returned a different number of vectors.');
    done += batch.length;
    const progress = P.chunked + (P.embedded - P.chunked) * (counts.total ? Math.min(1, done / counts.total) : 1);
    await withTenant(userId, async (tx) => {
      await tx.query(
        `UPDATE chunks c SET embedding = u.embedding::vector
           FROM unnest($1::uuid[], $2::text[]) AS u(id, embedding)
          WHERE c.id = u.id`,
        [batch.map((r) => r.id), vectors.map((vec) => toPgVector(vec))],
      );
      await updateStage(tx, v.id, 'embedding', progress);
    });
  }
  throw new Error('Embedding did not converge.');
}

async function loadDrafts(userId: string, versionId: string, title: string): Promise<ChunkDraft[]> {
  const rows = await withTenant(userId, async (tx) => {
    const res = await tx.query<ChunkDbRow>(
      `SELECT id, chunk_index, kind, section_path, page_start, page_end, content, token_count, flags
         FROM chunks WHERE version_id = $1 ORDER BY chunk_index`,
      [versionId],
    );
    return res.rows;
  });
  return rows.map((r) => ({
    index: r.chunk_index,
    kind: r.kind,
    sectionPath: r.section_path,
    pageStart: r.page_start,
    pageEnd: r.page_end,
    content: r.content,
    embedText: buildEmbedText(title, r.section_path, r.content),
    tokenCount: r.token_count,
    flags: r.flags ?? {},
  }));
}

async function ownerPrivacyMode(userId: string): Promise<PrivacyMode> {
  const { rows } = await systemDb.query<{ privacy_mode: PrivacyMode }>('SELECT privacy_mode FROM users WHERE id = $1', [
    userId,
  ]);
  const row = rows[0];
  if (!row) throw new IngestionCancelled('The account no longer exists.');
  return row.privacy_mode;
}

function emptyOverview(): DocumentOverview {
  return { summary: '', docType: 'Other', keyPoints: [], suggestedQuestions: [], generatedBy: 'extractive' };
}

/** summarizing (0.90–0.97): LLM overview with the owner's options; extractive fallback; never fails. */
async function summarize(
  ctx: PipelineContext,
  userId: string,
  v: VersionState,
  title: string,
  drafts: ChunkDraft[],
): Promise<DocumentOverview> {
  await setStage(userId, v.id, 'summarizing', P.embedded);
  try {
    const llm = await loadUserLlmOptions(userId, await ownerPrivacyMode(userId));
    const timeout = AbortSignal.timeout(OVERVIEW_TIMEOUT_MS);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    return await ctx.ingest.buildOverview({ title, chunks: drafts, chain: ctx.chain, llm, signal });
  } catch (err) {
    if (err instanceof IngestionCancelled) throw err;
    logger.warn({ versionId: v.id, err: err instanceof Error ? err.name : 'unknown' }, 'overview fell back to extractive');
    try {
      return ctx.ingest.extractiveOverview(title, drafts);
    } catch {
      return emptyOverview();
    }
  }
}

/**
 * finalizing (0.97–1.00), ONE transaction: version ready; flip documents.current_version_id;
 * the previous current version → superseded and its chunks deleted. An older version that
 * finishes after a newer one went live is kept as history only.
 */
async function finalize(
  userId: string,
  v: VersionState,
  overview: DocumentOverview,
  embeddingModel: string | null,
): Promise<IngestionOutcome> {
  return withTenant(userId, async (tx) => {
    const locked = await tx.query<{ current_version_id: string | null; status: VersionStatus }>(
      `SELECT d.current_version_id, v.status
         FROM document_versions v JOIN documents d ON d.id = v.document_id
        WHERE v.id = $1 FOR UPDATE OF v, d`,
      [v.id],
    );
    const row = locked.rows[0];
    if (!row || (row.status !== 'processing' && row.status !== 'queued')) throw new IngestionCancelled();
    await updateStage(tx, v.id, 'finalizing', P.summarized);
    const count = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM chunks WHERE version_id = $1', [v.id]);
    const chunkCount = count.rows[0]?.n ?? 0;

    const previous = row.current_version_id;
    let becomesCurrent = true;
    if (previous && previous !== v.id) {
      const prev = await tx.query<{ version_number: number }>(
        'SELECT version_number FROM document_versions WHERE id = $1',
        [previous],
      );
      const prevNumber = prev.rows[0]?.version_number;
      if (prevNumber !== undefined && prevNumber > v.version_number) becomesCurrent = false;
    }

    await tx.query(
      `UPDATE document_versions
          SET status = $2, stage = NULL, progress = 1, processed_at = now(), chunk_count = $3,
              overview = $4::jsonb, error = NULL, embedding_model = COALESCE($5, embedding_model),
              superseded_at = CASE WHEN $2 = 'superseded' THEN now() ELSE NULL END
        WHERE id = $1`,
      [v.id, becomesCurrent ? 'ready' : 'superseded', chunkCount, JSON.stringify(overview), embeddingModel],
    );
    if (!becomesCurrent) {
      await tx.query('DELETE FROM chunks WHERE version_id = $1', [v.id]);
      await tx.query('UPDATE documents SET updated_at = now() WHERE id = $1', [v.document_id]);
      return 'superseded';
    }
    if (previous && previous !== v.id) {
      await tx.query(
        `UPDATE document_versions SET status = 'superseded', superseded_at = now() WHERE id = $1`,
        [previous],
      );
      await tx.query('DELETE FROM chunks WHERE version_id = $1', [previous]);
    }
    await tx.query('UPDATE documents SET current_version_id = $2, updated_at = now() WHERE id = $1', [
      v.document_id,
      v.id,
    ]);
    return 'ready';
  });
}

export async function runIngestion(job: IngestJob, ctx: PipelineContext): Promise<IngestionOutcome> {
  const userId = job.user_id;
  const v = await loadVersion(userId, job.version_id);
  if (v.status !== 'queued' && v.status !== 'processing') return 'skipped';
  checkSignal(ctx.signal);

  const drafts = v.chunk_rows === 0 ? await parseAndChunk(ctx, userId, v) : null;
  checkSignal(ctx.signal);

  const title = await currentTitle(userId, v.document_id, v.doc_title);
  await embedChunks(ctx, userId, v, title, drafts);
  checkSignal(ctx.signal);

  const overview = await summarize(ctx, userId, v, title, drafts ?? (await loadDrafts(userId, v.id, title)));
  checkSignal(ctx.signal);

  return finalize(userId, v, overview, ctx.embedder?.id ?? null);
}
