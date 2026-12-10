import { describe, expect, it } from 'vitest';
import { isCsrfSafe } from '../../../src/lib/csrf.js';
import { isHttpError } from '../../../src/lib/errors.js';
import { fileExtension, inlineContentDisposition, kindFromFilename, mimeTypeFor } from '../../../src/lib/files.js';
import { idParam } from '../../../src/lib/validation.js';

const allowedOrigins = ['http://localhost:3000', 'https://docs.example.com'];

describe('isCsrfSafe', () => {
  const base = { origin: undefined, referer: undefined, hasSessionCookie: true, allowedOrigins };

  it('always allows safe methods', () => {
    expect(isCsrfSafe({ ...base, method: 'GET', origin: 'https://evil.example' })).toBe(true);
    expect(isCsrfSafe({ ...base, method: 'HEAD' })).toBe(true);
  });

  it('checks Origin first, then Referer', () => {
    expect(isCsrfSafe({ ...base, method: 'POST', origin: 'http://localhost:3000' })).toBe(true);
    expect(isCsrfSafe({ ...base, method: 'POST', origin: 'https://docs.example.com/' })).toBe(true);
    expect(isCsrfSafe({ ...base, method: 'DELETE', origin: 'https://evil.example' })).toBe(false);
    expect(isCsrfSafe({ ...base, method: 'POST', origin: 'null' })).toBe(false);
    expect(
      isCsrfSafe({ ...base, method: 'POST', origin: 'https://evil.example', referer: 'http://localhost:3000/x' }),
    ).toBe(false);
    expect(isCsrfSafe({ ...base, method: 'PUT', referer: 'https://docs.example.com/settings?x=1' })).toBe(true);
    expect(isCsrfSafe({ ...base, method: 'PUT', referer: 'https://docs.example.com.evil.example/' })).toBe(false);
    expect(isCsrfSafe({ ...base, method: 'PUT', referer: 'not a url' })).toBe(false);
  });

  it('lets header-less requests through only when no session cookie is present', () => {
    expect(isCsrfSafe({ ...base, method: 'POST' })).toBe(false);
    expect(isCsrfSafe({ ...base, method: 'POST', hasSessionCookie: false })).toBe(true);
  });

  it('accepts the host the browser addressed, so a forwarded or preview URL needs no configuration', () => {
    // Behind our web proxy: Host is the API, X-Forwarded-Host is what the browser typed.
    const forwarded = { ...base, requestHosts: ['studious-space-3000.app.github.dev', 'localhost:4000'] };
    expect(isCsrfSafe({ ...forwarded, method: 'POST', origin: 'https://studious-space-3000.app.github.dev' })).toBe(true);
    expect(isCsrfSafe({ ...forwarded, method: 'POST', origin: 'https://STUDIOUS-space-3000.app.github.dev' })).toBe(true);
    expect(isCsrfSafe({ ...forwarded, method: 'PUT', referer: 'https://studious-space-3000.app.github.dev/settings' })).toBe(true);
    // Another site is still another site, including look-alike hosts and a different port.
    expect(isCsrfSafe({ ...forwarded, method: 'POST', origin: 'https://evil.example' })).toBe(false);
    expect(isCsrfSafe({ ...forwarded, method: 'POST', origin: 'https://studious-space-3000.app.github.dev.evil.example' })).toBe(false);
    expect(isCsrfSafe({ ...forwarded, method: 'POST', origin: 'https://studious-space-3001.app.github.dev' })).toBe(false);
    expect(isCsrfSafe({ ...forwarded, method: 'POST', origin: 'null' })).toBe(false);
  });
});

describe('file kinds', () => {
  it('maps supported extensions and explains legacy formats', () => {
    expect(kindFromFilename('Report.PDF')).toBe('pdf');
    expect(kindFromFilename('notes.md')).toBe('md');
    expect(fileExtension('archive.tar.gz')).toBe('gz');
    expect(fileExtension('README')).toBe('');
    for (const [name, pattern] of [
      ['old.doc', /\.docx/],
      ['old.xls', /\.xlsx/],
      ['slides.pptx', /not supported/],
      ['noext', /not supported/],
    ] as const) {
      try {
        kindFromFilename(name);
        throw new Error('expected a 415');
      } catch (err) {
        expect(isHttpError(err) && err.status).toBe(415);
        expect((err as Error).message).toMatch(pattern);
      }
    }
  });

  it('serves canonical MIME types', () => {
    expect(mimeTypeFor('pdf')).toBe('application/pdf');
    expect(mimeTypeFor('csv')).toBe('text/csv; charset=utf-8');
  });

  it('builds a safe inline Content-Disposition with a UTF-8 filename', () => {
    expect(inlineContentDisposition('Q3 "final".pdf')).toBe(
      `inline; filename="Q3 _final_.pdf"; filename*=UTF-8''Q3%20_final_.pdf`,
    );
    expect(inlineContentDisposition('naïve\r\nX-Injected: 1.txt')).not.toMatch(/[\r\n]/);
    expect(inlineContentDisposition("it's (1).txt")).toBe(
      `inline; filename="it's (1).txt"; filename*=UTF-8''it%27s%20%281%29.txt`,
    );
  });
});

describe('idParam', () => {
  it('accepts UUIDs (lowercased) and turns anything else into a 404', () => {
    expect(idParam('0E7A3C1B-0000-4000-8000-000000000000')).toBe('0e7a3c1b-0000-4000-8000-000000000000');
    for (const bad of [undefined, '', '123', ['0e7a3c1b-0000-4000-8000-000000000000'], "1' OR '1'='1"]) {
      try {
        idParam(bad, 'Document');
        throw new Error('expected 404');
      } catch (err) {
        expect(isHttpError(err) && err.status).toBe(404);
      }
    }
  });
});
