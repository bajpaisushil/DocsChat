import type { ApiErrorCode } from '@docschat/shared';

/**
 * Throw an HttpError anywhere in a request handler; the error middleware turns it into
 * `{ error: { code, message, details } }` with the given status. `message` must be safe to show
 * to the user and must never include document content.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new HttpError(400, 'bad_request', message, details);
export const validationFailed = (message: string, details?: unknown) =>
  new HttpError(400, 'validation_failed', message, details);
export const unauthorized = (message = 'Please sign in to continue.') =>
  new HttpError(401, 'unauthorized', message);
export const forbidden = (message = 'You do not have access to this.') => new HttpError(403, 'forbidden', message);
/** Also used when a resource exists but belongs to someone else — never reveal existence. */
export const notFound = (what = 'Resource') => new HttpError(404, 'not_found', `${what} not found.`);
export const conflict = (message: string, details?: unknown) => new HttpError(409, 'conflict', message, details);
export const payloadTooLarge = (message: string) => new HttpError(413, 'payload_too_large', message);
export const unsupportedFileType = (message: string) => new HttpError(415, 'unsupported_file_type', message);
export const unavailable = (message: string) => new HttpError(503, 'unavailable', message);

export function isHttpError(err: unknown): err is HttpError {
  return err instanceof HttpError;
}
