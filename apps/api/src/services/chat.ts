import type { Request, Response } from 'express';
import type { ChatStreamEvent, CitationDTO, MessageStatus, ProviderId, VerificationDTO } from '@docschat/shared';
import { z } from 'zod';
import type { AuthUser } from '../auth/sessions.js';
import { withTenant } from '../db/pool.js';
import type { AppDeps } from '../deps-types.js';
import { conflict } from '../lib/errors.js';
import { openSse } from '../lib/sse.js';
import { documentScope, parseBody } from '../lib/validation.js';
import { logger } from '../logger.js';
import { sigmoid } from '../ml/types.js';
import { AllProvidersFailedError } from '../llm/types.js';
import type { AnswerResult, SourcePassage } from '../rag/types.js';
import { loadUserLlmOptions } from '../settings/ai-settings.js';
import { loadRagValues } from '../settings/rag-settings.js';
import {
  DEFAULT_CONVERSATION_TITLE,
  assertDocumentsExist,
  buildHistory,
  getConversationRow,
  loadMessage,
  titleFromQuestion,
} from './conversations.js';

export const MAX_QUESTION_CHARS = 4000;

export const sendMessageSchema = z.object({
  content: z
    .string()
    .transform((s) => s.trim())
    .pipe(
      z
        .string()
        .min(1, 'Type a question first')
        .max(MAX_QUESTION_CHARS, `Questions are limited to ${MAX_QUESTION_CHARS} characters`),
    ),
  clientId: z.string().trim().min(1, 'clientId is required').max(100, 'clientId is too long'),
  documentIds: documentScope.optional(),
});

export type ChatDeps = Pick<AppDeps, 'chain' | 'embedder' | 'reranker' | 'answerQuestion'>;

/** 0..1 relevance for display: reranker logit squashed, else cosine similarity. */
export function relevanceScore(scores: SourcePassage['scores']): number | null {
  if (scores.rerank !== null && Number.isFinite(scores.rerank)) return sigmoid(scores.rerank);
  if (scores.vector !== null && Number.isFinite(scores.vector)) return Math.max(0, Math.min(1, scores.vector));
  return null;
}

export function passageToCitation(p: SourcePassage): CitationDTO {
  return {
    marker: p.marker,
    documentId: p.documentId,
    versionId: p.versionId,
    documentTitle: p.documentTitle,
    versionNumber: p.versionNumber,
    isCurrentVersion: true, // retrieval only ever reads current versions
    pageStart: p.pageStart,
    pageEnd: p.pageEnd,
    sectionPath: p.sectionPath || null,
    snippet: p.content,
    kind: p.kind,
    score: relevanceScore(p.scores),
  };
}

/** Markers [n] / [n, m] that appear in (possibly partial) answer text. */
export function markersIn(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of text.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
    for (const n of (m[1] ?? '').split(',')) out.add(Number.parseInt(n.trim(), 10));
  }
  return out;
}

interface AssistantDraft {
  content: string;
  status: MessageStatus;
  answerStatus: AnswerResult['answerStatus'] | null;
  provider: ProviderId | null;
  model: string | null;
  fallbackReason: string | null;
  verification: VerificationDTO | null;
  citations: SourcePassage[];
}

/**
 * Saves the assistant message and its citation snapshots in one short transaction. Cited
 * documents/versions are locked FOR KEY SHARE first: a concurrent delete either finishes before
 * (we then store the answer as redacted) or waits and redacts what we stored.
 */
async function persistAssistant(
  userId: string,
  conversationId: string,
  replyTo: string,
  draft: AssistantDraft,
): Promise<string | null> {
  try {
    return await withTenant(userId, async (tx) => {
      const docIds = [...new Set(draft.citations.map((c) => c.documentId))];
      const versionIds = [...new Set(draft.citations.map((c) => c.versionId))];
      let redacted = false;
      if (docIds.length) {
        const docs = await tx.query('SELECT id FROM documents WHERE id = ANY($1::uuid[]) FOR KEY SHARE', [docIds]);
        const versions = await tx.query('SELECT id FROM document_versions WHERE id = ANY($1::uuid[]) FOR KEY SHARE', [
          versionIds,
        ]);
        redacted = docs.rowCount !== docIds.length || versions.rowCount !== versionIds.length;
      }
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO messages (user_id, conversation_id, role, content, status, reply_to, answer_status,
                               provider, model, fallback_reason, verification)
         VALUES ($1, $2, 'assistant', $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
         RETURNING id`,
        [
          userId,
          conversationId,
          redacted ? '' : draft.content,
          redacted ? 'redacted' : draft.status,
          replyTo,
          draft.answerStatus,
          draft.provider,
          draft.model,
          draft.fallbackReason,
          redacted || !draft.verification ? null : JSON.stringify(draft.verification),
        ],
      );
      const messageId = rows[0]?.id;
      if (!messageId) return null;
      if (!redacted && draft.citations.length) {
        const cs = draft.citations;
        await tx.query(
          `INSERT INTO message_citations (user_id, message_id, marker, document_id, version_id, chunk_id,
                                          document_title, version_number, page_start, page_end, section_path,
                                          kind, snippet, score)
           SELECT $1, $2, u.marker, u.document_id, u.version_id,
                  (SELECT k.id FROM chunks k WHERE k.id = u.chunk_id),
                  u.document_title, u.version_number, u.page_start, u.page_end, u.section_path, u.kind,
                  u.snippet, u.score
             FROM unnest($3::int[], $4::uuid[], $5::uuid[], $6::uuid[], $7::text[], $8::int[], $9::int[],
                         $10::int[], $11::text[], $12::text[], $13::text[], $14::real[])
                  AS u(marker, document_id, version_id, chunk_id, document_title, version_number, page_start,
                       page_end, section_path, kind, snippet, score)
           ON CONFLICT (message_id, marker) DO NOTHING`,
          [
            userId,
            messageId,
            cs.map((c) => c.marker),
            cs.map((c) => c.documentId),
            cs.map((c) => c.versionId),
            cs.map((c) => c.chunkId),
            cs.map((c) => c.documentTitle),
            cs.map((c) => c.versionNumber),
            cs.map((c) => c.pageStart),
            cs.map((c) => c.pageEnd),
            cs.map((c) => c.sectionPath || null),
            cs.map((c) => c.kind),
            cs.map((c) => c.content),
            cs.map((c) => relevanceScore(c.scores)),
          ],
        );
      }
      await tx.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conversationId]);
      return messageId;
    });
  } catch (err) {
    // e.g. the conversation (or account) was deleted while the answer streamed.
    logger.warn({ conversationId, err: err instanceof Error ? err.name : 'unknown' }, 'could not save the answer');
    return null;
  }
}

type Prepared =
  | { kind: 'replay'; userMessageId: string; replyId: string }
  | { kind: 'answer'; userMessageId: string; question: string; documentIds: string[] | null };

/** Same user + conversation + clientId already being answered in this process. */
const inFlight = new Set<string>();

/**
 * POST /api/conversations/:id/messages → SSE stream of ChatStreamEvent.
 * Everything that can fail with a JSON error happens before the stream opens.
 */
export async function handleSendMessage(
  req: Request,
  res: Response,
  deps: ChatDeps,
  user: AuthUser,
  conversationId: string,
): Promise<void> {
  const body = parseBody(sendMessageSchema, req.body);
  const flightKey = `${user.id}:${conversationId}:${body.clientId}`;
  if (inFlight.has(flightKey)) throw conflict('This message is already being answered.');

  const prepared = await withTenant<Prepared>(user.id, async (tx) => {
    const conv = await getConversationRow(tx, conversationId);
    if (body.documentIds !== undefined) await assertDocumentsExist(tx, body.documentIds);
    const scope = body.documentIds !== undefined ? body.documentIds : conv.document_ids;

    const existing = await tx.query<{ id: string; content: string }>(
      `SELECT id, content FROM messages WHERE conversation_id = $1 AND client_id = $2 AND role = 'user'`,
      [conv.id, body.clientId],
    );
    const prior = existing.rows[0];
    if (prior) {
      const replies = await tx.query<{ id: string; status: MessageStatus }>(
        `SELECT id, status FROM messages WHERE reply_to = $1 AND role = 'assistant' ORDER BY created_at DESC`,
        [prior.id],
      );
      const complete = replies.rows.find((r) => r.status === 'complete');
      if (complete) return { kind: 'replay', userMessageId: prior.id, replyId: complete.id };
      // A retry after an error/stop: answer the same question again in place of the old attempt.
      await tx.query(`DELETE FROM messages WHERE reply_to = $1 AND role = 'assistant'`, [prior.id]);
      await tx.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conv.id]);
      return { kind: 'answer', userMessageId: prior.id, question: prior.content, documentIds: scope };
    }

    const isFirst = await tx.query(`SELECT 1 FROM messages WHERE conversation_id = $1 AND role = 'user' LIMIT 1`, [
      conv.id,
    ]);
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO messages (user_id, conversation_id, role, content, status, client_id)
       VALUES ($1, $2, 'user', $3, 'complete', $4)
       RETURNING id`,
      [user.id, conv.id, body.content, body.clientId],
    );
    const userMessageId = inserted.rows[0]?.id;
    if (!userMessageId) throw new Error('message insert returned no row');
    const retitle = !isFirst.rowCount && conv.title === DEFAULT_CONVERSATION_TITLE;
    await tx.query(
      `UPDATE conversations SET updated_at = now(), title = CASE WHEN $2 THEN $3 ELSE title END WHERE id = $1`,
      [conv.id, retitle, titleFromQuestion(body.content)],
    );
    return { kind: 'answer', userMessageId, question: body.content, documentIds: scope };
  });

  if (prepared.kind === 'replay') {
    const [userMessage, reply] = await withTenant(user.id, async (tx) => [
      await loadMessage(tx, prepared.userMessageId),
      await loadMessage(tx, prepared.replyId),
    ]);
    const sse = openSse<ChatStreamEvent>(req, res);
    sse.send({ type: 'user_message', message: userMessage });
    sse.send({ type: 'final', message: reply });
    sse.close();
    return;
  }

  inFlight.add(flightKey);
  try {
    await streamAnswer(req, res, deps, user, conversationId, prepared);
  } finally {
    inFlight.delete(flightKey);
  }
}

async function streamAnswer(
  req: Request,
  res: Response,
  deps: ChatDeps,
  user: AuthUser,
  conversationId: string,
  prepared: Extract<Prepared, { kind: 'answer' }>,
): Promise<void> {
  const [userMessage, history] = await withTenant(user.id, async (tx) => [
    await loadMessage(tx, prepared.userMessageId),
    await buildHistory(tx, conversationId, prepared.userMessageId),
  ]);
  const [llm, searchSettings] = await Promise.all([
    loadUserLlmOptions(user.id, user.privacyMode),
    loadRagValues(user.id),
  ]);

  const sse = openSse<ChatStreamEvent>(req, res);
  sse.send({ type: 'user_message', message: userMessage });

  const started = Date.now();
  let text = '';
  let sources: SourcePassage[] = [];
  let provider: ProviderId | null = null;
  let model: string | null = null;
  let result: AnswerResult | null = null;
  let failure: unknown = null;

  try {
    const events = deps.answerQuestion(
      {
        userId: user.id,
        llm,
        question: prepared.question,
        history,
        documentIds: prepared.documentIds,
        search: {
          passagesPerAnswer: searchSettings.passagesPerAnswer,
          searchDepth: searchSettings.searchDepth,
        },
        signal: sse.signal,
      },
      { chain: deps.chain, embedder: deps.embedder, reranker: deps.reranker },
    );
    for await (const ev of events) {
      if (sse.signal.aborted && ev.type !== 'result') break;
      switch (ev.type) {
        case 'status':
          sse.send(ev.detail === undefined ? { type: 'status', stage: ev.stage } : { type: 'status', stage: ev.stage, detail: ev.detail });
          break;
        case 'sources':
          sources = ev.sources;
          sse.send({ type: 'sources', sources: ev.sources.map(passageToCitation) });
          break;
        case 'provider':
          provider = ev.provider;
          model = ev.model;
          sse.send({ type: 'provider', provider: ev.provider, model: ev.model });
          break;
        case 'delta':
          text += ev.text;
          sse.send({ type: 'delta', text: ev.text });
          break;
        case 'reset':
          text = '';
          sse.send({ type: 'reset', reason: ev.reason });
          break;
        case 'fallback':
          sse.send({ type: 'fallback', from: ev.from, to: ev.to, reason: ev.reason });
          break;
        case 'result':
          result = ev.result;
          break;
      }
      if (result) break;
    }
  } catch (err) {
    failure = err;
  }

  const ids = { conversationId, messageId: prepared.userMessageId };
  if (result) {
    const replyId = await persistAssistant(user.id, conversationId, prepared.userMessageId, {
      content: result.content,
      status: 'complete',
      answerStatus: result.answerStatus,
      provider: result.provider,
      model: result.model,
      fallbackReason: result.fallbackReason,
      verification: result.verification,
      citations: result.citations,
    });
    if (replyId) {
      const final = await withTenant(user.id, (tx) => loadMessage(tx, replyId));
      sse.send({ type: 'final', message: final });
    } else {
      sse.send({ type: 'error', code: 'not_found', message: 'This conversation no longer exists.' });
    }
    logger.info({ ...ids, ms: Date.now() - started, answerStatus: result.answerStatus, provider: result.provider }, 'answered');
  } else if (sse.signal.aborted) {
    const cited = markersIn(text);
    await persistAssistant(user.id, conversationId, prepared.userMessageId, {
      content: text,
      status: 'stopped',
      answerStatus: null,
      provider,
      model,
      fallbackReason: null,
      verification: null,
      citations: sources.filter((s) => cited.has(s.marker)),
    });
    logger.info({ ...ids, ms: Date.now() - started }, 'answer stopped by the client');
  } else {
    await persistAssistant(user.id, conversationId, prepared.userMessageId, {
      content: '',
      status: 'error',
      answerStatus: null,
      provider,
      model,
      fallbackReason: null,
      verification: null,
      citations: [],
    });
    const allFailed = failure instanceof AllProvidersFailedError;
    logger.error({ ...ids, err: failure instanceof Error ? failure.name : 'no result' }, 'answering failed');
    sse.send({
      type: 'error',
      code: allFailed ? 'all_providers_failed' : 'internal',
      message: allFailed
        ? 'No AI model could answer just now. Please try again in a moment.'
        : 'Something went wrong while answering. Please try again.',
    });
  }
  sse.close();
}
