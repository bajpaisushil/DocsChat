import type { Request, Response } from 'express';

/**
 * Minimal Server-Sent Events channel over an Express response.
 * Frames are `data: <json>\n\n`; a `: ping` comment every 15s keeps proxies from idling out.
 * `signal` aborts when the client disconnects — pass it to LLM calls so we stop paying for
 * tokens nobody will read.
 */
export interface SseChannel<E> {
  send(event: E): void;
  close(): void;
  readonly signal: AbortSignal;
  readonly closed: boolean;
}

export function openSse<E>(req: Request, res: Response): SseChannel<E> {
  const controller = new AbortController();
  let closed = false;

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable proxy buffering (nginx & friends)
  res.flushHeaders();
  res.write(': connected\n\n');

  const heartbeat = setInterval(() => {
    if (!closed) res.write(': ping\n\n');
  }, 15_000);

  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
  };

  // `close` fires on client disconnect (and after we end the response ourselves).
  res.on('close', () => {
    if (!res.writableFinished) controller.abort(new Error('client disconnected'));
    finish();
  });
  req.on('aborted', () => controller.abort(new Error('client aborted')));

  return {
    send(event: E) {
      if (closed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    },
    close() {
      if (closed) return;
      finish();
      if (!res.writableEnded) res.end();
    },
    get signal() {
      return controller.signal;
    },
    get closed() {
      return closed;
    },
  };
}
