import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { toErrorResponse } from '../../../src/lib/error-response.js';
import { HttpError, notFound } from '../../../src/lib/errors.js';

describe('toErrorResponse', () => {
  it('passes HttpErrors through with code, message and details', () => {
    expect(toErrorResponse(notFound('Document'))).toEqual({
      status: 404,
      body: { error: { code: 'not_found', message: 'Document not found.' } },
      unexpected: false,
    });
    expect(toErrorResponse(new HttpError(409, 'duplicate_document', 'Dup', { documentId: 'x' })).body).toEqual({
      error: { code: 'duplicate_document', message: 'Dup', details: { documentId: 'x' } },
    });
  });

  it('turns zod errors into validation_failed with per-field messages', () => {
    const schema = z.object({ email: z.email('Enter a valid email address'), age: z.number().min(18, 'Too young') });
    const parsed = schema.safeParse({ email: 'nope', age: 3 });
    if (parsed.success) throw new Error('expected failure');
    const res = toErrorResponse(parsed.error);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.details).toEqual({
      fields: { email: 'Enter a valid email address', age: 'Too young' },
    });
    expect(res.body.error.message).toContain('email: Enter a valid email address');
  });

  it('maps body-parser errors without echoing the body', () => {
    const tooLarge = Object.assign(new Error('request entity too large'), {
      status: 413,
      type: 'entity.too.large',
      expose: true,
    });
    expect(toErrorResponse(tooLarge)).toMatchObject({ status: 413, body: { error: { code: 'payload_too_large' } } });
    const badJson = Object.assign(new SyntaxError('Unexpected token'), {
      status: 400,
      type: 'entity.parse.failed',
      expose: true,
      body: '{"password": "hunter2"',
    });
    const res = toErrorResponse(badJson);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
  });

  it('hides unexpected errors behind a generic 500', () => {
    const res = toErrorResponse(new Error('duplicate key value violates unique constraint "users_email_key"'));
    expect(res).toEqual({
      status: 500,
      body: { error: { code: 'internal', message: 'Something went wrong on our side. Please try again.' } },
      unexpected: true,
    });
    expect(toErrorResponse('a string').status).toBe(500);
  });
});
