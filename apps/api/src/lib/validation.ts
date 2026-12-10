import { z } from 'zod';
import { notFound } from './errors.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Path ids: anything that is not a UUID cannot exist, so it is a 404 (not a 400) — the same answer
 * a valid id owned by someone else gets.
 */
export function idParam(value: string | string[] | undefined, what = 'Resource'): string {
  if (!isUuid(value)) throw notFound(what);
  return value.toLowerCase();
}

/** Parses a request body; a ZodError becomes a 400 validation_failed in the error handler. */
export function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  return schema.parse(body ?? {});
}

/** Lenient UUID (any version) for ids inside JSON bodies. */
export const uuidString = z.string().trim().regex(UUID_RE, 'Must be a valid id').transform((s) => s.toLowerCase());

/** `documentIds` scope: null/omitted = all documents; an empty list also means all. */
export const documentScope = z
  .array(uuidString)
  .max(200, 'Too many documents selected')
  .nullable()
  .transform((ids) => (ids && ids.length > 0 ? [...new Set(ids)] : null));
