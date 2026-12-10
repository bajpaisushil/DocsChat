/**
 * Minimal HTTP client for the DocsChat API, used by the evaluation harness. It behaves like a
 * browser: one cookie jar per user, an Origin header on every request, chunked uploads and
 * Server-Sent Events for chat.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type {
  ApiErrorBody,
  ChatStreamEvent,
  CompleteUploadResponse,
  ConversationDTO,
  ConversationDetailDTO,
  CreateUploadResponse,
  DocumentDTO,
  MatchDocumentResponse,
  MessageDTO,
  UserDTO,
} from '@docschat/shared';

const MIME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
};

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(`${status} ${code}: ${message}`);
  }
}

export interface AskResult {
  message: MessageDTO | null;
  error: { code: string; message: string } | null;
  events: ChatStreamEvent[];
  firstTokenMs: number | null;
  totalMs: number;
}

export class DocsChatClient {
  private cookie = '';

  constructor(
    private readonly baseUrl: string,
    private readonly origin: string,
  ) {}

  private async request(
    method: string,
    path: string,
    body?: unknown,
    raw?: Uint8Array<ArrayBuffer>,
  ): Promise<Response> {
    const headers: Record<string, string> = { Origin: this.origin };
    if (this.cookie) headers.Cookie = this.cookie;
    let payload: BodyInit | undefined;
    if (raw) {
      headers['Content-Type'] = 'application/octet-stream';
      payload = raw;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    // The API rate-limits chat messages per user. The harness asks faster than a person would,
    // so wait and retry instead of failing the run.
    let res = await fetch(new URL(path, this.baseUrl), { method, headers, body: payload });
    for (let attempt = 0; res.status === 429 && attempt < 6; attempt++) {
      await res.body?.cancel();
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitSeconds =
        Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) : 10;
      await new Promise((r) => setTimeout(r, waitSeconds * 1000));
      res = await fetch(new URL(path, this.baseUrl), { method, headers, body: payload });
    }
    const setCookie = res.headers.getSetCookie();
    for (const line of setCookie) {
      const pair = line.split(';')[0] ?? '';
      if (pair.startsWith('dc_session=')) this.cookie = pair.endsWith('=') ? '' : pair;
    }
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body);
    if (!res.ok) throw await toError(res);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  /** Returns the HTTP status without throwing, for access-control checks. */
  async status(method: string, path: string, body?: unknown): Promise<number> {
    const res = await this.request(method, path, body);
    await res.body?.cancel();
    return res.status;
  }

  health(): Promise<{ ok: boolean; db: boolean }> {
    return this.json('GET', '/api/health');
  }

  signup(name: string, email: string, password: string): Promise<UserDTO> {
    return this.json('POST', '/api/auth/signup', { name, email, password });
  }

  login(email: string, password: string): Promise<UserDTO> {
    return this.json('POST', '/api/auth/login', { email, password });
  }

  deleteAccount(): Promise<void> {
    return this.json('DELETE', '/api/auth/me', { confirm: 'DELETE' });
  }

  listDocuments(): Promise<DocumentDTO[]> {
    return this.json('GET', '/api/documents');
  }

  deleteDocument(id: string): Promise<void> {
    return this.json('DELETE', `/api/documents/${id}`);
  }

  /** Asks the API whether a file is a duplicate or looks like a new version of a document. */
  async match(filePath: string): Promise<MatchDocumentResponse> {
    const bytes = new Uint8Array(await readFile(filePath));
    return this.json<MatchDocumentResponse>('POST', '/api/documents/match', {
      filename: basename(filePath),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.byteLength,
    });
  }

  /**
   * Uploads a file the way the web app does: match first, then create, send parts, complete.
   * When `asNewVersionOf` is set the file becomes a new version of that document.
   */
  async upload(filePath: string, asNewVersionOf?: string): Promise<DocumentDTO> {
    const bytes = new Uint8Array(await readFile(filePath));
    const filename = basename(filePath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const match = await this.match(filePath);
    if (match.duplicate) return match.duplicate;

    const created = await this.json<CreateUploadResponse>('POST', '/api/uploads', {
      filename,
      sizeBytes: bytes.byteLength,
      mimeType: MIME_TYPES[extname(filename).toLowerCase()] ?? 'application/octet-stream',
      sha256,
      ...(asNewVersionOf ? { documentId: asNewVersionOf } : {}),
    });
    for (let part = 0; part < created.totalParts; part++) {
      const chunk = bytes.subarray(part * created.partSize, (part + 1) * created.partSize);
      const res = await this.request(
        'PUT',
        `/api/uploads/${created.uploadId}/parts/${part}`,
        undefined,
        chunk,
      );
      if (!res.ok) throw await toError(res);
      await res.body?.cancel();
    }
    const done = await this.json<CompleteUploadResponse>(
      'POST',
      `/api/uploads/${created.uploadId}/complete`,
    );
    return done.document;
  }

  /** Polls until every listed document has settled (current version ready, or pending failed). */
  async waitForDocuments(ids: string[], timeoutMs: number): Promise<DocumentDTO[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const docs = (await this.listDocuments()).filter((d) => ids.includes(d.id));
      const settled = docs.every((d) => d.pending === null || d.pending.status === 'failed');
      if (docs.length === ids.length && settled) return docs;
      if (Date.now() > deadline) {
        const waiting = docs
          .filter((d) => d.pending && d.pending.status !== 'failed')
          .map((d) => d.title);
        throw new Error(`Timed out waiting for: ${waiting.join(', ')}`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  createConversation(documentIds: string[] | null = null): Promise<ConversationDTO> {
    return this.json('POST', '/api/conversations', { documentIds });
  }

  getConversation(id: string): Promise<ConversationDetailDTO> {
    return this.json('GET', `/api/conversations/${id}`);
  }

  /** Sends a question and reads the SSE stream to the end. */
  async ask(
    conversationId: string,
    content: string,
    clientId: string = randomUUID(),
  ): Promise<AskResult> {
    const started = performance.now();
    const res = await this.request('POST', `/api/conversations/${conversationId}/messages`, {
      content,
      clientId,
    });
    if (!res.ok || !res.body) throw await toError(res);

    const events: ChatStreamEvent[] = [];
    let firstTokenMs: number | null = null;
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (data) {
          const event = JSON.parse(data) as ChatStreamEvent;
          if (event.type === 'delta' && firstTokenMs === null)
            firstTokenMs = performance.now() - started;
          events.push(event);
        }
        boundary = buffer.indexOf('\n\n');
      }
    }

    const final = events.find((e) => e.type === 'final');
    const error = events.find((e) => e.type === 'error');
    return {
      message: final?.type === 'final' ? final.message : null,
      error: error?.type === 'error' ? { code: error.code, message: error.message } : null,
      events,
      firstTokenMs,
      totalMs: performance.now() - started,
    };
  }
}

async function toError(res: Response): Promise<ApiRequestError> {
  try {
    const body = (await res.json()) as ApiErrorBody;
    return new ApiRequestError(res.status, body.error.code, body.error.message);
  } catch {
    return new ApiRequestError(res.status, 'unknown', res.statusText);
  }
}
