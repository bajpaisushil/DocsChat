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
  /**
   * The host the browser addressed: `X-Forwarded-Host` as set by our own web proxy, else `Host`.
   * A request whose Origin has this host is same-origin by definition, whatever the URL the app
   * happens to be served from (a forwarded port, a LAN address, a preview domain).
   */
  requestHosts?: string[];
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

/** The first value of a possibly comma-separated forwarding header, lower-cased. */
function firstHost(value: string | undefined): string | null {
  const first = value?.split(',')[0]?.trim().toLowerCase();
  return first ? first : null;
}

/**
 * State-changing requests must come from one of our own origins: one listed in APP_ORIGIN, or
 * the very host the browser addressed (same-origin). `Origin` wins when present (browsers send it
 * on every cross-site and same-origin POST); otherwise `Referer`. A request with neither header
 * and no session cookie cannot ride on a victim's session, so it may pass (curl, server-to-server
 * health checks, the first signup).
 *
 * Why the same-host rule is safe: a page on another site cannot make the victim's browser send
 * our host in `Origin`, and it cannot add `X-Forwarded-Host` to a cross-site request without a
 * CORS preflight, which this API never grants.
 */
export function isCsrfSafe(input: CsrfInput): boolean {
  if (SAFE_METHODS.has(input.method.toUpperCase())) return true;
  const allowed = new Set(input.allowedOrigins.map((o) => o.replace(/\/$/, '')));
  const sameHosts = new Set((input.requestHosts ?? []).map((h) => h.toLowerCase()));
  const isOurs = (origin: string): boolean => {
    if (allowed.has(origin.replace(/\/$/, ''))) return true;
    const host = hostOf(origin);
    return host !== null && sameHosts.has(host);
  };
  if (input.origin !== undefined && input.origin !== '') {
    return input.origin !== 'null' && isOurs(input.origin);
  }
  if (input.referer) {
    const origin = originOf(input.referer);
    return origin !== null && isOurs(origin);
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
      requestHosts: [firstHost(req.get('x-forwarded-host')), firstHost(req.get('host'))].filter(
        (host): host is string => host !== null,
      ),
    });
    if (ok) next();
    else next(forbidden('This request was blocked because it did not come from the DocsChat app.'));
  };
}
