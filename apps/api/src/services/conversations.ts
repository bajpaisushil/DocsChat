import type { ConversationDTO, ConversationDetailDTO, MessageDTO } from '@docschat/shared';
import { z } from 'zod';
import type { TenantTx } from '../db/pool.js';
import { notFound, validationFailed } from '../lib/errors.js';
import { documentScope } from '../lib/validation.js';
import type { PriorTurn } from '../rag/types.js';
import {
  CITATION_COLUMNS,
  MESSAGE_COLUMNS,
  toConversationDTO,
  toMessageDTO,
  type CitationRow,
  type ConversationRow,
  type MessageRow,
} from './dto.js';

export const DEFAULT_CONVERSATION_TITLE = 'New chat';
export const TITLE_MAX = 60;
export const HISTORY_EXCHANGES = 3;

const titleField = z
  .string()
  .transform((s) => s.replace(/\s+/g, ' ').trim())
  .pipe(z.string().min(1, 'Title cannot be empty').max(200, 'Title is too long'));

export const createConversationSchema = z.object({
  documentIds: documentScope.optional(),
  title: titleField.optional(),
});

export const updateConversationSchema = z.object({
  documentIds: documentScope.optional(),
  title: titleField.optional(),
});

/** Conversation title from the first question: whitespace collapsed, at most 60 characters. */
export function titleFromQuestion(question: string): string {
  const flat = question.replace(/\s+/g, ' ').trim();
  if (flat.length <= TITLE_MAX) return flat || DEFAULT_CONVERSATION_TITLE;
  return `${flat.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

const CONVERSATION_COLUMNS = 'id, title, document_ids, created_at, updated_at';

/** Rejects a scope naming documents the user does not have (deleted, or someone else's). */
export async function assertDocumentsExist(tx: TenantTx, ids: string[] | null | undefined): Promise<void> {
  if (!ids || ids.length === 0) return;
  const { rows } = await tx.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM documents WHERE id = ANY($1::uuid[])',
    [ids],
  );
  if ((rows[0]?.n ?? 0) !== ids.length) {
    throw validationFailed('Some of the selected documents no longer exist.', {
      fields: { documentIds: 'Unknown document' },
    });
  }
}

export async function listConversations(tx: TenantTx): Promise<ConversationDTO[]> {
  const { rows } = await tx.query<ConversationRow>(
    `SELECT ${CONVERSATION_COLUMNS} FROM conversations ORDER BY updated_at DESC, created_at DESC`,
  );
  return rows.map(toConversationDTO);
}

export async function getConversationRow(tx: TenantTx, id: string): Promise<ConversationRow> {
  const { rows } = await tx.query<ConversationRow>(`SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE id = $1`, [
    id,
  ]);
  const row = rows[0];
  if (!row) throw notFound('Conversation');
  return row;
}

export async function createConversation(
  tx: TenantTx,
  input: z.infer<typeof createConversationSchema>,
): Promise<ConversationDTO> {
  await assertDocumentsExist(tx, input.documentIds);
  const { rows } = await tx.query<ConversationRow>(
    `INSERT INTO conversations (user_id, title, document_ids) VALUES ($1, $2, $3::uuid[])
     RETURNING ${CONVERSATION_COLUMNS}`,
    [tx.userId, input.title ?? DEFAULT_CONVERSATION_TITLE, input.documentIds ?? null],
  );
  const row = rows[0];
  if (!row) throw new Error('conversation insert returned no row');
  return toConversationDTO(row);
}

export async function updateConversation(
  tx: TenantTx,
  id: string,
  input: z.infer<typeof updateConversationSchema>,
): Promise<ConversationDTO> {
  const current = await getConversationRow(tx, id);
  if (input.documentIds !== undefined) await assertDocumentsExist(tx, input.documentIds);
  const { rows } = await tx.query<ConversationRow>(
    `UPDATE conversations SET title = $2, document_ids = $3::uuid[], updated_at = now()
      WHERE id = $1 RETURNING ${CONVERSATION_COLUMNS}`,
    [
      id,
      input.title ?? current.title,
      input.documentIds === undefined ? current.document_ids : input.documentIds,
    ],
  );
  const row = rows[0];
  if (!row) throw notFound('Conversation');
  return toConversationDTO(row);
}

export async function deleteConversation(tx: TenantTx, id: string): Promise<void> {
  const res = await tx.query('DELETE FROM conversations WHERE id = $1', [id]);
  if (!res.rowCount) throw notFound('Conversation');
}

/** Messages (with citations; isCurrentVersion via documents.current_version_id), oldest first. */
export async function loadMessages(
  tx: TenantTx,
  where: { conversationId: string } | { messageIds: string[] },
): Promise<MessageDTO[]> {
  const { rows } =
    'conversationId' in where
      ? await tx.query<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.conversation_id = $1
            ORDER BY m.created_at, (m.role = 'assistant')`,
          [where.conversationId],
        )
      : await tx.query<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.id = ANY($1::uuid[])
            ORDER BY m.created_at, (m.role = 'assistant')`,
          [where.messageIds],
        );
  const assistantIds = rows.filter((r) => r.role === 'assistant').map((r) => r.id);
  const citations = new Map<string, CitationRow[]>();
  if (assistantIds.length) {
    const res = await tx.query<CitationRow>(
      `SELECT ${CITATION_COLUMNS}
         FROM message_citations c LEFT JOIN documents d ON d.id = c.document_id
        WHERE c.message_id = ANY($1::uuid[]) ORDER BY c.marker`,
      [assistantIds],
    );
    for (const c of res.rows) {
      const list = citations.get(c.message_id);
      if (list) list.push(c);
      else citations.set(c.message_id, [c]);
    }
  }
  return rows.map((r) => toMessageDTO(r, citations.get(r.id) ?? []));
}

export async function loadMessage(tx: TenantTx, id: string): Promise<MessageDTO> {
  const [msg] = await loadMessages(tx, { messageIds: [id] });
  if (!msg) throw notFound('Message');
  return msg;
}

export async function getConversationDetail(tx: TenantTx, id: string): Promise<ConversationDetailDTO> {
  const conversation = toConversationDTO(await getConversationRow(tx, id));
  return { conversation, messages: await loadMessages(tx, { conversationId: id }) };
}

/**
 * The last 3 exchanges before `beforeMessageId`, oldest first. A prior answer is withheld (null)
 * when it was redacted, did not complete, or cites a version that is no longer current.
 */
export async function buildHistory(tx: TenantTx, conversationId: string, beforeMessageId: string): Promise<PriorTurn[]> {
  const { rows } = await tx.query<{
    question: string;
    answer: string | null;
    answer_status: string | null;
    stale: boolean | null;
  }>(
    `SELECT u.content AS question, a.content AS answer, a.status AS answer_status,
            EXISTS (
              SELECT 1 FROM message_citations c LEFT JOIN documents d ON d.id = c.document_id
               WHERE c.message_id = a.id
                 AND (c.version_id IS NULL OR d.current_version_id IS DISTINCT FROM c.version_id)
            ) AS stale
       FROM messages u
       LEFT JOIN LATERAL (
         SELECT x.id, x.content, x.status FROM messages x
          WHERE x.reply_to = u.id AND x.role = 'assistant'
          ORDER BY x.created_at DESC LIMIT 1
       ) a ON true
      WHERE u.conversation_id = $1 AND u.role = 'user' AND u.id <> $2
        AND u.created_at < (SELECT created_at FROM messages WHERE id = $2)
      ORDER BY u.created_at DESC
      LIMIT $3`,
    [conversationId, beforeMessageId, HISTORY_EXCHANGES],
  );
  return rows.reverse().map((r) => ({
    question: r.question,
    answer: r.answer_status === 'complete' && !r.stale && r.answer ? r.answer : null,
  }));
}
