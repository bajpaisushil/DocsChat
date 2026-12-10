import type { ApiErrorBody, ApiErrorCode } from '@docschat/shared';
import { ZodError } from 'zod';
import { isHttpError } from './errors.js';

export interface ErrorResponse {
  status: number;
  body: ApiErrorBody;
  /** true = unexpected (5xx); log it. Client errors are not logged as errors. */
  unexpected: boolean;
}

const GENERIC_MESSAGE = 'Something went wrong on our side. Please try again.';

function body(code: ApiErrorCode, message: string, details?: unknown): ApiErrorBody {
  return details === undefined ? { error: { code, message } } : { error: { code, message, details } };
}

function fieldPath(path: ReadonlyArray<PropertyKey>): string {
  return path.length ? path.map((p) => String(p)).join('.') : '_';
}

/** Field → first message, e.g. `{ email: 'Invalid email address' }`. */
export function zodFieldMessages(err: ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of err.issues) {
    const key = fieldPath(issue.path);
    fields[key] ??= issue.message;
  }
  return fields;
}

interface BodyParserError {
  status: number;
  type: string;
}

function isBodyParserError(err: unknown): err is BodyParserError {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as Record<string, unknown>;
  return typeof e.type === 'string' && typeof e.status === 'number' && typeof e.expose === 'boolean';
}

/**
 * Turns anything thrown by a handler into a safe JSON error. Internals (SQL, stack traces,
 * library messages) never reach the client.
 */
export function toErrorResponse(err: unknown): ErrorResponse {
  if (isHttpError(err)) {
    return { status: err.status, body: body(err.code, err.message, err.details), unexpected: err.status >= 500 };
  }
  if (err instanceof ZodError) {
    const fields = zodFieldMessages(err);
    const summary = Object.entries(fields)
      .slice(0, 3)
      .map(([k, m]) => (k === '_' ? m : `${k}: ${m}`))
      .join('; ');
    return {
      status: 400,
      body: body('validation_failed', summary ? `Please check your input — ${summary}` : 'Please check your input.', {
        fields,
      }),
      unexpected: false,
    };
  }
  if (isBodyParserError(err)) {
    if (err.type === 'entity.too.large') {
      return { status: 413, body: body('payload_too_large', 'The request body is too large.'), unexpected: false };
    }
    if (err.type === 'entity.parse.failed') {
      return { status: 400, body: body('bad_request', 'The request body is not valid JSON.'), unexpected: false };
    }
    if (err.status >= 400 && err.status < 500) {
      return { status: err.status, body: body('bad_request', 'The request could not be read.'), unexpected: false };
    }
  }
  return { status: 500, body: body('internal', GENERIC_MESSAGE), unexpected: true };
}
