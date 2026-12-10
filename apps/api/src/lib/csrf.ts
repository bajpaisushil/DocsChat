import type { RequestHandler } from 'express';
import { forbidden } from './errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface CsrfInput {
  method: string;
  origin: string | undefined;
  referer: string | undefined;
  /** The request carries a session cookie (only cookie-authenticated requests are CSRF-relevant). */
  hasSessionCookie: boolean;
  allowedOrigins: string[];
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * State-changing requests must come from one of our own origins. `Origin` wins when present
 * (browsers send it on every cross-site and same-origin POST); otherwise `Referer`. A request with
 * neither header and no session cookie cannot ride on a victim's session, so it may pass (curl,
 * server-to-server health checks, the first signup).
 */
export function isCsrfSafe(input: CsrfInput): boolean {
  if (SAFE_METHODS.has(input.method.toUpperCase())) return true;
  const allowed = new Set(input.allowedOrigins.map((o) => o.replace(/\/$/, '')));
  if (input.origin !== undefined && input.origin !== '') {
    return input.origin !== 'null' && allowed.has(input.origin.replace(/\/$/, ''));
  }
  if (input.referer) {
    const origin = originOf(input.referer);
    return origin !== null && allowed.has(origin);
  }
  return !input.hasSessionCookie;
}

export function csrfProtection(allowedOrigins: string[], sessionCookie: string): RequestHandler {
  return (req, _res, next) => {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const cookie = cookies?.[sessionCookie];
    const ok = isCsrfSafe({
      method: req.method,
      origin: req.get('origin'),
      referer: req.get('referer'),
      hasSessionCookie: typeof cookie === 'string' && cookie.length > 0,
      allowedOrigins,
    });
    if (ok) next();
    else next(forbidden('This request was blocked because it did not come from the DocsChat app.'));
  };
}
