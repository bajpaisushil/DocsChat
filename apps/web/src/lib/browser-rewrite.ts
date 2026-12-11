"use client";

import type { ConversationDetailDTO, MessageDTO } from "@docschat/shared";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { api, isApiError } from "./api";
import { BROWSER_MODEL_LABEL, BrowserModelMissingError, generateInBrowser, isBrowserModelActive } from "./browser-llm";

/**
 * When the server could only return "passages only" (no AI model answered), the model installed in
 * this browser writes the answer from the same passages. The server then checks it like any other
 * answer and only replaces the passages when it passes. Kept outside React, keyed by message id, so
 * the work goes on while the user moves between screens.
 */
export interface BrowserRewrite {
  phase: "loading" | "writing" | "checking" | "kept";
  /** What the model has written so far. */
  text: string;
  /** Why the passages were kept (phase "kept"). */
  note: string | null;
}

/** Long enough for a processor-only device, short enough that nobody waits forever. */
const WRITING_LIMIT_MS = 5 * 60 * 1000;
/** The API accepts at most this many characters. */
const MAX_ANSWER_CHARS = 6000;

const NOTE_NOT_ACCEPTED =
  "The model in your browser wrote an answer, but it couldn't be confirmed against your documents, so the passages are shown instead.";
const NOTE_EMPTY = "The model in your browser didn't write an answer, so the passages are shown instead.";
const NOTE_TOO_SLOW = "The model in your browser took too long, so the passages are shown instead.";
const NOTE_MISSING =
  "The model is no longer stored in this browser, so the passages are shown instead. You can install it again in Settings.";
const NOTE_FAILED = "The model in your browser couldn't write an answer this time, so the passages are shown instead.";

const rewrites = new Map<string, BrowserRewrite>();
const listeners = new Set<() => void>();
/** Rewrites run one at a time. */
let queue: Promise<void> = Promise.resolve();

function emit() {
  for (const listener of listeners) listener();
}

function put(messageId: string, next: BrowserRewrite | null) {
  if (next) rewrites.set(messageId, next);
  else rewrites.delete(messageId);
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The rewrite running (or just finished) for this message, or null when there is none. */
export function useBrowserRewrite(messageId: string): BrowserRewrite | null {
  return useSyncExternalStore(
    subscribe,
    () => rewrites.get(messageId) ?? null,
    () => null,
  );
}

/** Starts a rewrite in the background when this is a passages-only answer and the browser model is on. */
export function maybeRewriteInBrowser(client: QueryClient, message: MessageDTO) {
  if (message.role !== "assistant" || message.status !== "complete") return;
  if (message.answerStatus !== "passages_only" || message.citations.length === 0) return;
  if (rewrites.has(message.id) || !isBrowserModelActive()) return;
  put(message.id, { phase: "loading", text: "", note: null });
  queue = queue.then(() => rewrite(client, message));
}

function noteFor(error: unknown, timedOut: boolean): string {
  if (timedOut) return NOTE_TOO_SLOW;
  if (error instanceof BrowserModelMissingError) return NOTE_MISSING;
  // The answer changed or went away meanwhile (asked again, document deleted): nothing to explain.
  if (isApiError(error) && error.status >= 400 && error.status < 500 && error.message) return error.message;
  return NOTE_FAILED;
}

async function rewrite(client: QueryClient, message: MessageDTO): Promise<void> {
  const { id, conversationId } = message;
  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, WRITING_LIMIT_MS);

  try {
    const prompt = await api.conversations.browserPrompt(conversationId, id, controller.signal);
    let written = "";
    const text = await generateInBrowser({
      system: prompt.system,
      prompt: prompt.prompt,
      maxNewTokens: prompt.maxNewTokens,
      signal: controller.signal,
      onText: (piece) => {
        written += piece;
        put(id, { phase: "writing", text: written, note: null });
      },
    });
    window.clearTimeout(timer);

    const answer = text.trim().slice(0, MAX_ANSWER_CHARS);
    if (!answer) {
      put(id, { phase: "kept", text: "", note: NOTE_EMPTY });
      return;
    }
    put(id, { phase: "checking", text: answer, note: null });
    const response = await api.conversations.browserAnswer(conversationId, id, {
      text: answer,
      model: BROWSER_MODEL_LABEL,
    });
    if (!response.accepted) {
      put(id, { phase: "kept", text: "", note: response.reason ?? NOTE_NOT_ACCEPTED });
      return;
    }
    const queryKey = ["conversation", conversationId];
    // A refetch still in flight would put the passages-only answer back: stop it first.
    await client.cancelQueries({ queryKey });
    client.setQueryData<ConversationDetailDTO>(queryKey, (old) =>
      old ? { ...old, messages: old.messages.map((m) => (m.id === id ? response.message : m)) } : old,
    );
    put(id, null);
    void client.invalidateQueries({ queryKey });
  } catch (error) {
    put(id, { phase: "kept", text: "", note: noteFor(error, timedOut) });
  } finally {
    window.clearTimeout(timer);
  }
}
