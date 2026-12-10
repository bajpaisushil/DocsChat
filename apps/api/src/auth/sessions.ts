import { createHash, randomBytes } from 'node:crypto';
import type { CookieOptions, Response } from 'express';
import type { PrivacyMode, UserDTO } from '@docschat/shared';
import { config } from '../config.js';
import { systemDb } from '../db/pool.js';

/**
 * Sessions: a random 32-byte token lives only in the `dc_session` cookie; the database stores
 * sha256(token). Sessions slide: each use (at most every few minutes) pushes the expiry forward.
 */

export const SESSION_COOKIE = 'dc_session';
const TOUCH_AFTER_MS = 5 * 60 * 1000;

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  privacyMode: PrivacyMode;
  createdAt: Date;
}

export interface UserRow {
  id: string;
  email: string;
  name: string;
  privacy_mode: PrivacyMode;
  created_at: Date;
}

export function toAuthUser(row: UserRow): AuthUser {
  return { id: row.id, email: row.email, name: row.name, privacyMode: row.privacy_mode, createdAt: row.created_at };
}

export function toUserDTO(user: AuthUser): UserDTO {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    privacyMode: user.privacyMode,
    createdAt: user.createdAt.toISOString(),
  };
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function ttlMs(): number {
  return config.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
}

export function sessionCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.COOKIE_SECURE,
    path: '/',
    maxAge: ttlMs(),
  };
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, sessionCookieOptions());
}

export function clearSessionCookie(res: Response): void {
  const { maxAge: _maxAge, ...opts } = sessionCookieOptions();
  res.clearCookie(SESSION_COOKIE, opts);
}

/** Creates a session and returns the raw token (to be put in the cookie, never stored). */
export async function createSession(userId: string, userAgent: string | undefined): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await systemDb.query(
    `INSERT INTO sessions (user_id, token_hash, user_agent, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
    [userId, hashToken(token), userAgent?.slice(0, 300) ?? null, ttlMs() / 1000],
  );
  return token;
}

interface SessionLookupRow extends UserRow {
  session_id: string;
  last_seen_at: Date;
}

/** The signed-in user for a raw cookie token, or null when unknown/expired. Slides the expiry. */
export async function findSessionUser(token: string): Promise<AuthUser | null> {
  if (!token || token.length > 200) return null;
  const { rows } = await systemDb.query<SessionLookupRow>(
    `SELECT s.id AS session_id, s.last_seen_at, u.id, u.email, u.name, u.privacy_mode, u.created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  if (Date.now() - row.last_seen_at.getTime() > TOUCH_AFTER_MS) {
    await systemDb.query(
      `UPDATE sessions SET last_seen_at = now(), expires_at = now() + make_interval(secs => $2) WHERE id = $1`,
      [row.session_id, ttlMs() / 1000],
    );
  }
  return toAuthUser(row);
}

export async function deleteSession(token: string): Promise<void> {
  await systemDb.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
}

/** Housekeeping: expired sessions are useless; drop them. */
export async function deleteExpiredSessions(): Promise<number> {
  const res = await systemDb.query('DELETE FROM sessions WHERE expires_at <= now()');
  return res.rowCount ?? 0;
}
