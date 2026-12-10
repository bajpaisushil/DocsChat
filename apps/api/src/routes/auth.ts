import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { DeleteAccountRequest, LoginRequest, SignupRequest, UpdateMeRequest } from '@docschat/shared';
import { getUser, requireUser, sessionToken, setUser } from '../auth/middleware.js';
import { MIN_PASSWORD_LENGTH, hashPassword, verifyAgainstDummy, verifyPassword } from '../auth/password.js';
import {
  clearSessionCookie,
  createSession,
  deleteSession,
  setSessionCookie,
  toAuthUser,
  toUserDTO,
  type UserRow,
} from '../auth/sessions.js';
import { systemDb } from '../db/pool.js';
import { HttpError, conflict } from '../lib/errors.js';
import { parseBody } from '../lib/validation.js';

const nameField = z
  .string()
  .transform((s) => s.replace(/\s+/g, ' ').trim())
  .pipe(z.string().min(1, 'Enter your name').max(100, 'Name is too long'));

const emailField = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email('Enter a valid email address').max(254, 'Email is too long'));

const signupSchema = z.object({
  name: nameField,
  email: emailField,
  password: z
    .string()
    .min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters`)
    .max(256, 'Password is too long'),
}) satisfies z.ZodType<SignupRequest, unknown>;

const loginSchema = z.object({
  email: emailField,
  password: z.string().min(1, 'Enter your password').max(256, 'Password is too long'),
}) satisfies z.ZodType<LoginRequest, unknown>;

const updateMeSchema = z.object({
  name: nameField.optional(),
  privacyMode: z.enum(['standard', 'local_only']).optional(),
}) satisfies z.ZodType<UpdateMeRequest, unknown>;

const deleteAccountSchema = z.object({
  confirm: z.literal('DELETE', { error: 'Type DELETE to confirm' }),
}) satisfies z.ZodType<DeleteAccountRequest, unknown>;

const USER_COLUMNS = 'id, email, name, privacy_mode, created_at';
const INVALID_LOGIN = 'Email or password is incorrect.';

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}

export function authRouter(authLimiter: RequestHandler): Router {
  const router = Router();

  router.post('/signup', authLimiter, async (req, res) => {
    const input = parseBody(signupSchema, req.body);
    const passwordHash = await hashPassword(input.password);
    let row: UserRow | undefined;
    try {
      const result = await systemDb.query<UserRow>(
        `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING ${USER_COLUMNS}`,
        [input.email, input.name, passwordHash],
      );
      row = result.rows[0];
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('An account with this email already exists. Try signing in.');
      throw err;
    }
    if (!row) throw new Error('user insert returned no row');
    const token = await createSession(row.id, req.get('user-agent'));
    setSessionCookie(res, token);
    res.status(201).json(toUserDTO(toAuthUser(row)));
  });

  router.post('/login', authLimiter, async (req, res) => {
    const input = parseBody(loginSchema, req.body);
    const { rows } = await systemDb.query<UserRow & { password_hash: string }>(
      `SELECT ${USER_COLUMNS}, password_hash FROM users WHERE lower(email) = $1`,
      [input.email],
    );
    const row = rows[0];
    if (!row) {
      await verifyAgainstDummy(input.password);
      throw new HttpError(401, 'unauthorized', INVALID_LOGIN);
    }
    if (!(await verifyPassword(input.password, row.password_hash))) {
      throw new HttpError(401, 'unauthorized', INVALID_LOGIN);
    }
    const token = await createSession(row.id, req.get('user-agent'));
    setSessionCookie(res, token);
    res.json(toUserDTO(toAuthUser(row)));
  });

  router.post('/logout', async (req, res) => {
    const token = sessionToken(req);
    if (token) await deleteSession(token);
    clearSessionCookie(res);
    res.status(204).end();
  });

  router.get('/me', requireUser, (req, res) => {
    res.json(toUserDTO(getUser(req)));
  });

  router.patch('/me', requireUser, async (req, res) => {
    const user = getUser(req);
    const input = parseBody(updateMeSchema, req.body);
    const { rows } = await systemDb.query<UserRow>(
      `UPDATE users SET name = COALESCE($2, name), privacy_mode = COALESCE($3, privacy_mode), updated_at = now()
        WHERE id = $1 RETURNING ${USER_COLUMNS}`,
      [user.id, input.name ?? null, input.privacyMode ?? null],
    );
    const row = rows[0];
    if (!row) throw new HttpError(401, 'unauthorized', 'Please sign in to continue.');
    const updated = toAuthUser(row);
    setUser(req, updated);
    res.json(toUserDTO(updated));
  });

  /** Whole-account deletion: the users row cascades to every table that holds the user's data. */
  router.delete('/me', requireUser, async (req, res) => {
    const user = getUser(req);
    parseBody(deleteAccountSchema, req.body);
    await systemDb.query('DELETE FROM users WHERE id = $1', [user.id]);
    clearSessionCookie(res);
    res.status(204).end();
  });

  return router;
}
