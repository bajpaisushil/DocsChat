import type { BrowserAnswerRequest, BrowserAnswerResponse, BrowserPromptDTO } from '@docschat/shared';
import { z } from 'zod';
import { withTenant, type TenantTx } from '../db/pool.js';
import { conflict, notFound } from '../lib/errors.js';
import { logger } from '../logger.js';
import type { Reranker } from '../ml/types.js';
import { normalizeMarkers } from '../rag/citations.js';
import { quotesItsSources } from '../rag/quotes.js';
import { buildBrowserAnswerPrompt } from '../rag/prompts.js';
import type { SourcePassage } from '../rag/types.js';
import { verifyAnswer } from '../rag/verify.js';
import { loadMessage } from './conversations.js';

/**
 * Answers written by a model in the user's own browser.
 *
 * When no AI model on the server could answer, the stored answer is "passages only". The browser
 * may then ask for a prompt built from those passages, run its own small model, and send the text
 * back. That text is untrusted: it is checked like a cloud model's answer, with a stricter rule on
 * top because the model is tiny and gets meaning wrong in ways the figure check cannot see (in
 * testing it wrote "closed" where the document said "open"). So it may only quote: its answer
 * replaces the passages only if every sentence is in the passage it cites, word for word.
 * Otherwise the passages stay, because a wrong answer is worse than no answer.
 */

export const MAX_BROWSER_ANSWER_CHARS = 6000;

export const browserAnswerSchema = z.object({
  text: z
    .string('The answer must be text.')
    .trim()
    .min(1, 'The answer is empty.')
    .max(MAX_BROWSER_ANSWER_CHARS, `The answer is too long (at most ${MAX_BROWSER_ANSWER_CHARS} characters).`),
  model: z
    .string('The model name must be text.')
    .trim()
    .min(1, 'The model name is missing.')
    .max(80, 'The model name is too long.')
    .regex(/^[\w .:()/-]+$/, 'The model name has characters that are not allowed.'),
}) satisfies z.ZodType<BrowserAnswerRequest, unknown>;

export const BROWSER_FALLBACK_REASON =
  'No AI model on the server was available, so the model in your browser wrote this answer.';
export const BROWSER_UNCHECKED_REASON =
  "The model in your browser wrote an answer that couldn't be checked against your documents, so the passages are shown instead.";
export const BROWSER_WRONG_FIGURE_REASON =
  "The model in your browser wrote a figure that isn't in the passage it cited, so the passages are shown instead.";
export const BROWSER_REWORDED_REASON =
  "The model in your browser changed the wording of your document, and a small model can't be trusted to do that, so the passages are shown instead.";
export const BROWSER_NOT_FOUND_REASON =
  "The model in your browser couldn't find the answer in these passages, so they are shown as they are.";

const NOT_REWRITABLE = 'Only a "passages only" answer can be rewritten by the model in your browser.';

interface CitationSnapshotRow {
  id: string;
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
  flags: { suspicious?: boolean; ocr?: boolean } | null;
}

interface PassagesOnlyAnswer {
  question: string;
  /** The stored passages, numbered as they are in the stored answer. */
  sources: SourcePassage[];
}

/**
 * The question and passages behind a complete "passages only" answer. Row-level security makes
 * another user's message invisible, so that is a 404 like any unknown id.
 */
async function loadPassagesOnly(
  tx: TenantTx,
  conversationId: string,
  messageId: string,
  opts: { lock?: boolean } = {},
): Promise<PassagesOnlyAnswer> {
  const { rows } = await tx.query<{ status: string; answer_status: string | null; question: string | null }>(
    `SELECT m.status, m.answer_status, q.content AS question
       FROM messages m LEFT JOIN messages q ON q.id = m.reply_to
      WHERE m.id = $1 AND m.conversation_id = $2 AND m.role = 'assistant'${opts.lock ? ' FOR UPDATE OF m' : ''}`,
    [messageId, conversationId],
  );
  const message = rows[0];
  if (!message) throw notFound('Message');
  if (message.status !== 'complete' || message.answer_status !== 'passages_only' || !message.question) {
    throw conflict(NOT_REWRITABLE);
  }

  const citations = await tx.query<CitationSnapshotRow>(
    `SELECT c.id, c.marker, c.document_id, c.version_id, c.document_title, c.version_number, c.page_start,
            c.page_end, c.section_path, c.kind, c.snippet, c.score, k.flags
       FROM message_citations c LEFT JOIN chunks k ON k.id = c.chunk_id
      WHERE c.message_id = $1
      ORDER BY c.marker`,
    [messageId],
  );
  const sources: SourcePassage[] = [];
  for (const c of citations.rows) {
    // A citation loses its document only when that document was deleted, and then the answer is redacted.
    if (!c.document_id || !c.version_id) throw conflict(NOT_REWRITABLE);
    sources.push({
      // The snapshot row's own id: unique per passage, and still there after the chunk is gone.
      chunkId: c.id,
      documentId: c.document_id,
      versionId: c.version_id,
      documentTitle: c.document_title,
      versionNumber: c.version_number,
      kind: c.kind,
      sectionPath: c.section_path ?? '',
      pageStart: c.page_start,
      pageEnd: c.page_end,
      content: c.snippet,
      flags: c.flags ?? {},
      scores: { vector: c.score, keyword: null, rrf: 0, rerank: null },
      marker: c.marker,
    });
  }
  if (!sources.length) throw conflict('This answer has no passages to write from.');
  return { question: message.question, sources };
}

/** GET …/browser-prompt: what the browser model should read. */
export async function getBrowserPrompt(
  userId: string,
  conversationId: string,
  messageId: string,
): Promise<BrowserPromptDTO> {
  const { question, sources } = await withTenant(userId, (tx) => loadPassagesOnly(tx, conversationId, messageId));
  return buildBrowserAnswerPrompt(question, sources);
}

/** POST …/browser-answer: check what the browser model wrote and, if it holds up, store it. */
export async function submitBrowserAnswer(
  userId: string,
  conversationId: string,
  messageId: string,
  input: z.infer<typeof browserAnswerSchema>,
  deps: { reranker: Reranker | null },
): Promise<BrowserAnswerResponse> {
  const { sources } = await withTenant(userId, (tx) => loadPassagesOnly(tx, conversationId, messageId));

  // No transaction is open here: the support check may run the reranker.
  const outcome = await verifyAnswer(normalizeMarkers(input.text), sources, deps);
  const status = outcome.verification.status;
  const wrongFigure = outcome.verification.flagged.some((s) => s.flags.includes('number_not_in_source'));
  if ((status !== 'verified' && status !== 'partial') || wrongFigure) {
    const message = await withTenant(userId, (tx) => loadMessage(tx, messageId));
    logger.info({ conversationId, messageId, answerStatus: status, wrongFigure }, 'browser model answer not accepted');
    let reason = BROWSER_UNCHECKED_REASON;
    if (status === 'not_found') reason = BROWSER_NOT_FOUND_REASON;
    else if (wrongFigure) reason = BROWSER_WRONG_FIGURE_REASON;
    return { accepted: false, message, reason };
  }
  if (!quotesItsSources(outcome.content, outcome.citations)) {
    const message = await withTenant(userId, (tx) => loadMessage(tx, messageId));
    logger.info({ conversationId, messageId, answerStatus: status }, 'browser model answer not accepted: not a quote');
    return { accepted: false, message, reason: BROWSER_REWORDED_REASON };
  }

  const oldMarkerBySnapshot = new Map(sources.map((s) => [s.chunkId, s.marker]));
  const oldMarkers: number[] = [];
  const newMarkers: number[] = [];
  for (const cited of outcome.citations) {
    const old = oldMarkerBySnapshot.get(cited.chunkId);
    if (old === undefined) continue;
    oldMarkers.push(old);
    newMarkers.push(cited.marker);
  }

  const message = await withTenant(userId, async (tx) => {
    // The lock and the re-check close the gap since the first read: a second submit, or a document
    // delete that redacted this answer in the meantime, ends here with a 409.
    const current = await loadPassagesOnly(tx, conversationId, messageId, { lock: true });
    // Same order as saving a new answer: a concurrent document delete either finished before (the
    // answer is redacted, caught above) or waits for this transaction and redacts what it stores.
    const documentIds = [...new Set(current.sources.map((s) => s.documentId))];
    const locked = await tx.query('SELECT id FROM documents WHERE id = ANY($1::uuid[]) FOR KEY SHARE', [documentIds]);
    if (locked.rowCount !== documentIds.length) throw conflict(NOT_REWRITABLE);

    // Keep only the passages the answer cites, renumbered 1..n as the answer now refers to them.
    // Markers are unique per message, so they pass through negative numbers on the way.
    await tx.query('DELETE FROM message_citations WHERE message_id = $1 AND NOT (marker = ANY($2::int[]))', [
      messageId,
      oldMarkers,
    ]);
    await tx.query(
      `UPDATE message_citations c SET marker = -m.new_marker
         FROM unnest($2::int[], $3::int[]) AS m(old_marker, new_marker)
        WHERE c.message_id = $1 AND c.marker = m.old_marker`,
      [messageId, oldMarkers, newMarkers],
    );
    await tx.query('UPDATE message_citations SET marker = -marker WHERE message_id = $1 AND marker < 0', [messageId]);
    await tx.query(
      `UPDATE messages
          SET content = $2, answer_status = $3, provider = 'browser', model = $4, fallback_reason = $5,
              verification = $6::jsonb
        WHERE id = $1`,
      [messageId, outcome.content, status, input.model, BROWSER_FALLBACK_REASON, JSON.stringify(outcome.verification)],
    );
    return loadMessage(tx, messageId);
  });
  logger.info({ conversationId, messageId, answerStatus: status }, 'browser model answer stored');
  return { accepted: true, message, reason: null };
}
