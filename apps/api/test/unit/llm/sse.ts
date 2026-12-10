/** Test doubles for `fetch`: canned SSE / JSON responses, with the outgoing requests recorded. */

export interface SseEvent {
  event: string;
  data: unknown;
}

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
}

export interface FakeFetch {
  fetch: typeof globalThis.fetch;
  requests: RecordedRequest[];
}

function encodeSse(events: SseEvent[]): string {
  return events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('');
}

export function sseResponse(events: SseEvent[]): Response {
  return new Response(encodeSse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/**
 * An SSE response that sends `events` and then stays open until the request is aborted, the way
 * a real connection behaves when the caller cancels mid-answer.
 */
export function hangingSseResponse(events: SseEvent[], signal: AbortSignal | null | undefined): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(encodeSse(events)));
      const fail = (): void => controller.error(new DOMException('This operation was aborted', 'AbortError'));
      if (signal?.aborted) fail();
      else signal?.addEventListener('abort', fail, { once: true });
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function parseBody(body: unknown): Record<string, unknown> {
  if (typeof body !== 'string') return {};
  const parsed: unknown = JSON.parse(body);
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

/** A fetch that answers every call with `respond(...)` and records what was sent. */
export function fakeFetch(respond: (request: RecordedRequest, init: RequestInit | undefined) => Response): FakeFetch {
  const requests: RecordedRequest[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const recorded: RecordedRequest = {
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: parseBody(init?.body),
    };
    requests.push(recorded);
    if (init?.signal?.aborted) return Promise.reject(new DOMException('This operation was aborted', 'AbortError'));
    return Promise.resolve(respond(recorded, init));
  };
  return { fetch, requests };
}
