import type { Request, RequestHandler } from 'express';
import { unauthorized } from '../lib/errors.js';
import { SESSION_COOKIE, findSessionUser, type AuthUser } from './sessions.js';

/** Request → signed-in user. A WeakMap keeps this typed without augmenting Express globally. */
const users = new WeakMap<Request, AuthUser>();

export function sessionToken(req: Request): string | null {
  const raw: unknown = req.cookies?.[SESSION_COOKIE];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/** 401 unless the request carries a valid session; attaches { id, email, name, privacyMode }. */
export const requireUser: RequestHandler = async (req, _res, next) => {
  const token = sessionToken(req);
  const user = token ? await findSessionUser(token) : null;
  if (!user) {
    next(unauthorized());
    return;
  }
  users.set(req, user);
  next();
};

/** The signed-in user of a request that passed `requireUser`. */
export function getUser(req: Request): AuthUser {
  const user = users.get(req);
  if (!user) throw unauthorized();
  return user;
}

/** Update the cached user after PATCH /me in the same request. */
export function setUser(req: Request, user: AuthUser): void {
  users.set(req, user);
}
