"use client";

import type {
  ChatStage,
  ChatStreamEvent,
  CitationDTO,
  ConversationDetailDTO,
  ConversationDTO,
  MessageDTO,
  ProviderId,
} from "@docschat/shared";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { api, ApiError, isApiError } from "./api";
import { maybeRewriteInBrowser } from "./browser-rewrite";
import { isChatStreamEvent, postSse } from "./sse";

/**
 * Live answers, kept outside React so a stream keeps going (and stays visible) while the user
 * moves between screens. One in-flight turn per conversation. Components subscribe with
 * {@link useChatTurn}; finished turns are written into the TanStack Query cache.
 */

export interface DraftAnswer {
  stage: ChatStage | null;
  stageDetail: string | null;
  sources: CitationDTO[];
  provider: ProviderId | null;
  model: string | null;
  text: string;
  /** Plain-language notes such as "Claude was busy, so OpenAI is answering". */
  notices: string[];
}

export interface ChatTurn {
  conversationId: string;
  clientId: string;
  content: string;
  documentIds: string[] | null | undefined;
  createdAt: string;
  /** The persisted user message, once the server confirmed it. */
  userMessage: MessageDTO | null;
  phase: "streaming" | "error";
  draft: DraftAnswer;
  error: { code: string; message: string } | null;
}

const turns = new Map<string, ChatTurn>();
const controllers = new Map<string, AbortController>();
const listeners = new Set<() => void>();
let frame: number | null = null;

function emitNow() {
  frame = null;
  for (const listener of listeners) listener();
}

/** Batch bursts of deltas into one render per animation frame. */
function emit(immediate = false) {
  if (immediate || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    if (frame !== null && typeof window !== "undefined") window.cancelAnimationFrame(frame);
    emitNow();
    return;
  }
  if (frame === null) frame = window.requestAnimationFrame(emitNow);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function update(conversationId: string, fn: (turn: ChatTurn) => ChatTurn, immediate = false) {
  const current = turns.get(conversationId);
  if (!current) return;
  turns.set(conversationId, fn(current));
  emit(immediate);
}

function remove(conversationId: string) {
  turns.delete(conversationId);
  controllers.delete(conversationId);
  emit(true);
}

export function hasActiveTurn(conversationId: string): boolean {
  return turns.get(conversationId)?.phase === "streaming";
}

export function useChatTurn(conversationId: string | null): ChatTurn | null {
  return useSyncExternalStore(
    subscribe,
    () => (conversationId ? (turns.get(conversationId) ?? null) : null),
    () => null,
  );
}

/** RFC 4122 v4 id; `crypto.randomUUID` is missing outside secure contexts (http://lan-ip). */
export function newClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    try {
      return crypto.randomUUID();
    } catch {
      // fall through
    }
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const emptyDraft = (): DraftAnswer => ({
  stage: null,
  stageDetail: null,
  sources: [],
  provider: null,
  model: null,
  text: "",
  notices: [],
});

function mergeMessages(existing: MessageDTO[], additions: MessageDTO[]): MessageDTO[] {
  const ids = new Set(additions.map((m) => m.id));
  return [...existing.filter((m) => !ids.has(m.id) && m.status !== "streaming"), ...additions];
}

function commitMessages(client: QueryClient, conversationId: string, additions: MessageDTO[]) {
  client.setQueryData<ConversationDetailDTO>(["conversation", conversationId], (old) =>
    old ? { ...old, messages: mergeMessages(old.messages, additions) } : old,
  );
}

function applyEvent(client: QueryClient, conversationId: string, event: ChatStreamEvent) {
  switch (event.type) {
    case "user_message":
      update(conversationId, (t) => ({ ...t, userMessage: event.message }), true);
      return;
    case "status":
      update(conversationId, (t) => ({
        ...t,
        draft: { ...t.draft, stage: event.stage, stageDetail: event.detail ?? null },
      }));
      return;
    case "sources":
      update(conversationId, (t) => ({ ...t, draft: { ...t.draft, sources: event.sources } }));
      return;
    case "provider":
      update(conversationId, (t) => ({ ...t, draft: { ...t.draft, provider: event.provider, model: event.model } }));
      return;
    case "delta":
      update(conversationId, (t) => ({ ...t, draft: { ...t.draft, text: t.draft.text + event.text } }));
      return;
    case "reset":
      update(conversationId, (t) => ({
        ...t,
        draft: { ...t.draft, text: "", notices: [...t.draft.notices, event.reason] },
      }));
      return;
    case "fallback":
      update(conversationId, (t) => ({ ...t, draft: { ...t.draft, notices: [...t.draft.notices, event.reason] } }));
      return;
    case "final": {
      const turn = turns.get(conversationId);
      const additions = [turn?.userMessage, event.message].filter((m): m is MessageDTO => !!m);
      commitMessages(client, conversationId, additions);
      remove(conversationId);
      void client.invalidateQueries({ queryKey: ["conversations"] });
      void client.invalidateQueries({ queryKey: ["conversation", conversationId] });
      // No AI model answered: the one installed in this browser (if any) writes it from the passages.
      maybeRewriteInBrowser(client, event.message);
      return;
    }
    case "error":
      update(
        conversationId,
        (t) => ({ ...t, phase: "error", error: { code: event.code, message: event.message } }),
        true,
      );
      return;
  }
}

function run(client: QueryClient, turn: ChatTurn) {
  const { conversationId } = turn;
  controllers.get(conversationId)?.abort();
  const controller = new AbortController();
  controllers.set(conversationId, controller);
  turns.set(conversationId, turn);
  emit(true);

  void postSse<ChatStreamEvent>(api.conversations.messagesUrl(conversationId), {
    body: {
      content: turn.content,
      clientId: turn.clientId,
      ...(turn.documentIds !== undefined ? { documentIds: turn.documentIds } : {}),
    },
    signal: controller.signal,
    isEvent: isChatStreamEvent,
    onEvent: (event) => {
      if (controllers.get(conversationId) === controller) applyEvent(client, conversationId, event);
    },
  })
    .then(() => {
      if (controllers.get(conversationId) !== controller) return;
      const current = turns.get(conversationId);
      if (current?.phase === "streaming") {
        update(
          conversationId,
          (t) => ({
            ...t,
            phase: "error",
            error: { code: "interrupted", message: "The answer was interrupted before it finished." },
          }),
          true,
        );
      }
    })
    .catch((err: unknown) => {
      if (controllers.get(conversationId) !== controller) return;
      if (isApiError(err) && err.code === "aborted") return;
      const message = isApiError(err) ? err.message : "Something went wrong while answering.";
      const code = isApiError(err) ? err.code : "unknown";
      update(conversationId, (t) => ({ ...t, phase: "error", error: { code, message } }), true);
      if (isApiError(err) && err.status === 401) void client.invalidateQueries({ queryKey: ["me"] });
    });
}

export function sendMessage(
  client: QueryClient,
  conversationId: string,
  content: string,
  documentIds?: string[] | null,
): void {
  if (hasActiveTurn(conversationId)) return;
  run(client, {
    conversationId,
    clientId: newClientId(),
    content,
    documentIds,
    createdAt: new Date().toISOString(),
    userMessage: null,
    phase: "streaming",
    draft: emptyDraft(),
    error: null,
  });
}

/** Re-send a failed turn with the same clientId — the server makes this idempotent. */
export function retryTurn(client: QueryClient, conversationId: string): void {
  const turn = turns.get(conversationId);
  if (!turn || turn.phase === "streaming") return;
  run(client, { ...turn, phase: "streaming", error: null, draft: emptyDraft() });
}

export function dismissTurn(conversationId: string): void {
  controllers.get(conversationId)?.abort();
  remove(conversationId);
}

/**
 * Stop generating. The server keeps what was written (status "stopped"); we show the same
 * immediately and then re-sync with the server.
 */
export function stopTurn(client: QueryClient, conversationId: string): void {
  const turn = turns.get(conversationId);
  const controller = controllers.get(conversationId);
  if (!turn) return;
  controller?.abort();
  const now = new Date().toISOString();
  const userMessage: MessageDTO = turn.userMessage ?? {
    id: `local-user-${turn.clientId}`,
    conversationId,
    role: "user",
    content: turn.content,
    status: "complete",
    createdAt: turn.createdAt,
    answerStatus: null,
    provider: null,
    model: null,
    fallbackReason: null,
    citations: [],
    verification: null,
  };
  const additions: MessageDTO[] = [userMessage];
  if (turn.draft.text.trim()) {
    additions.push({
      id: `local-stopped-${turn.clientId}`,
      conversationId,
      role: "assistant",
      content: turn.draft.text,
      status: "stopped",
      createdAt: now,
      answerStatus: null,
      provider: turn.draft.provider,
      model: turn.draft.model,
      fallbackReason: null,
      citations: turn.draft.sources,
      verification: null,
    });
  }
  commitMessages(client, conversationId, additions);
  remove(conversationId);
  window.setTimeout(() => {
    void client.invalidateQueries({ queryKey: ["conversation", conversationId] });
    void client.invalidateQueries({ queryKey: ["conversations"] });
  }, 1200);
}

/**
 * Start a brand-new conversation with a first question: create it, seed the caches so the
 * chat screen renders instantly, start streaming, and return the new id for navigation.
 */
export async function startConversation(
  client: QueryClient,
  content: string,
  documentIds: string[] | null,
): Promise<string> {
  const conversation = await api.conversations.create({
    documentIds,
    title: content.trim().slice(0, 60),
  });
  client.setQueryData<ConversationDTO[]>(["conversations"], (old) => [
    conversation,
    ...(old ?? []).filter((c) => c.id !== conversation.id),
  ]);
  client.setQueryData<ConversationDetailDTO>(["conversation", conversation.id], { conversation, messages: [] });
  sendMessage(client, conversation.id, content);
  return conversation.id;
}

export function describeError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return "Something went wrong. Please try again.";
}
