import type { ChatStreamEvent, PullEvent } from "@docschat/shared";
import { ApiError, networkError, toApiError } from "./api";

/**
 * Incremental Server-Sent Events parser. Feed it decoded text chunks in any split; it calls
 * `onData` once per complete event with the event's `data:` payload (multi-line data joined
 * with "\n"). Comment lines (": ping") and other fields (event:, id:, retry:) are ignored.
 */
export function createSseParser(onData: (data: string) => void) {
  let buffer = "";
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length > 0) onData(dataLines.join("\n"));
    dataLines = [];
  };

  const processLine = (line: string) => {
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      let newline = buffer.search(/\r\n|\r|\n/);
      while (newline !== -1) {
        // A lone "\r" at the very end might be the first half of "\r\n": wait for more input.
        if (buffer[newline] === "\r" && newline === buffer.length - 1) break;
        const line = buffer.slice(0, newline);
        const width = buffer.startsWith("\r\n", newline) ? 2 : 1;
        buffer = buffer.slice(newline + width);
        processLine(line);
        newline = buffer.search(/\r\n|\r|\n/);
      }
    },
    /** End of stream: a final event without a trailing blank line is still delivered. */
    flush() {
      if (buffer !== "") {
        processLine(buffer.replace(/\r$/, ""));
        buffer = "";
      }
      dispatch();
    },
  };
}

const CHAT_EVENT_TYPES = new Set<ChatStreamEvent["type"]>([
  "user_message",
  "status",
  "sources",
  "provider",
  "delta",
  "reset",
  "fallback",
  "final",
  "error",
]);

const PULL_EVENT_TYPES = new Set<PullEvent["type"]>(["progress", "done", "error"]);

function hasType(value: unknown): value is { type: string } {
  return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

export function isChatStreamEvent(value: unknown): value is ChatStreamEvent {
  return hasType(value) && CHAT_EVENT_TYPES.has(value.type as ChatStreamEvent["type"]);
}

export function isPullEvent(value: unknown): value is PullEvent {
  return hasType(value) && PULL_EVENT_TYPES.has(value.type as PullEvent["type"]);
}

interface PostSseOptions<E> {
  body: unknown;
  signal?: AbortSignal;
  isEvent: (value: unknown) => value is E;
  onEvent: (event: E) => void;
}

/**
 * POST a JSON body and consume the `text/event-stream` response, calling `onEvent` for every
 * well-formed frame. Resolves when the server ends the stream; rejects with ApiError for HTTP
 * errors, network failures and aborts (code "aborted").
 */
export async function postSse<E>(url: string, { body, signal, isEvent, onEvent }: PostSseOptions<E>): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal,
      cache: "no-store",
    });
  } catch (err) {
    throw networkError(err);
  }
  if (!res.ok) throw await toApiError(res);
  if (!res.body) throw new ApiError(res.status, "unknown", "The server sent an empty response.");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser((data) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return; // ignore malformed frames rather than killing the whole answer
    }
    if (isEvent(parsed)) onEvent(parsed);
  });

  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.flush();
  } catch (err) {
    if (signal?.aborted) throw new ApiError(0, "aborted", "Cancelled.");
    throw networkError(err);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (signal?.aborted) throw new ApiError(0, "aborted", "Cancelled.");
}
