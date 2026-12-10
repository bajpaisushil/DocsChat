import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApiErrorBody, UserDTO } from '@docschat/shared';
import { closeDatabase, countRows, resetDatabase, systemDb } from './helpers/db.js';
import { ORIGIN, PASSWORD, browser, buildApp, signup } from './helpers/http.js';

const { app } = buildApp();

beforeAll(resetDatabase);
afterAll(closeDatabase);

function errorCode(body: unknown): string | undefined {
  return (body as ApiErrorBody).error?.code;
}

describe('auth', () => {
  it('signs up, sets an httpOnly session cookie, and stores only a hashed password and token', async () => {
    const agent = browser(app);
    const res = await agent
      .post('/api/auth/signup')
      .send({ name: '  Ada   Lovelace ', email: 'Ada@Example.com ', password: PASSWORD })
      .expect(201);
    const user = res.body as UserDTO;
    expect(user).toMatchObject({ name: 'Ada Lovelace', email: 'ada@example.com', privacyMode: 'standard' });
    expect(Object.keys(user).sort()).toEqual(['createdAt', 'email', 'id', 'name', 'privacyMode']);

    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/dc_session=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\//);

    const { rows } = await systemDb.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [
      user.id,
    ]);
    expect(rows[0]?.password_hash).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(rows[0]?.password_hash).not.toContain(PASSWORD);
    const token = /dc_session=([^;]+)/.exec(cookie)?.[1] ?? '';
    expect(await countRows('sessions', 'token_hash = $1', [token])).toBe(0); // only sha256(token) is stored
    expect(await countRows('sessions', 'user_id = $1', [user.id])).toBe(1);

    const me = await agent.get('/api/auth/me').expect(200);
    expect(me.body).toEqual(user);
  });

  it('rejects a duplicate email (case-insensitive) with 409', async () => {
    const res = await browser(app)
      .post('/api/auth/signup')
      .send({ name: 'Ada', email: 'ADA@example.com', password: PASSWORD })
      .expect(409);
    expect(errorCode(res.body)).toBe('conflict');
  });

  it('validates signup input with field messages', async () => {
    const res = await browser(app)
      .post('/api/auth/signup')
      .send({ name: '', email: 'not-an-email', password: 'short' })
      .expect(400);
    const body = res.body as ApiErrorBody;
    expect(body.error.code).toBe('validation_failed');
    const fields = (body.error.details as { fields: Record<string, string> }).fields;
    expect(Object.keys(fields).sort()).toEqual(['email', 'name', 'password']);
    expect(JSON.stringify(body)).not.toMatch(/stack|at Object|zod/i);
  });

  it('logs in with the right password and refuses a wrong one with a generic message', async () => {
    const { email } = await signup(app, 'Grace');
    const wrong = await browser(app).post('/api/auth/login').send({ email, password: 'wrong password!' }).expect(401);
    expect((wrong.body as ApiErrorBody).error.message).toBe('Email or password is incorrect.');
    const unknown = await browser(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'wrong password!' })
      .expect(401);
    expect((unknown.body as ApiErrorBody).error.message).toBe('Email or password is incorrect.');

    const agent = browser(app);
    const ok = await agent.post('/api/auth/login').send({ email: email.toUpperCase(), password: PASSWORD }).expect(200);
    expect((ok.body as UserDTO).email).toBe(email);
    await agent.get('/api/auth/me').expect(200);
  });

  it('logs out: deletes the session and clears the cookie', async () => {
    const { agent, user } = await signup(app);
    const before = await countRows('sessions', 'user_id = $1', [user.id]);
    const res = await agent.post('/api/auth/logout').expect(204);
    expect(String(res.headers['set-cookie'])).toMatch(/dc_session=;/);
    expect(await countRows('sessions', 'user_id = $1', [user.id])).toBe(before - 1);
    const me = await agent.get('/api/auth/me').expect(401);
    expect(errorCode(me.body)).toBe('unauthorized');
  });

  it('updates the profile and privacy mode', async () => {
    const { agent } = await signup(app);
    const res = await agent.patch('/api/auth/me').send({ name: 'Renamed', privacyMode: 'local_only' }).expect(200);
    expect(res.body).toMatchObject({ name: 'Renamed', privacyMode: 'local_only' });
    await agent.patch('/api/auth/me').send({ privacyMode: 'cloud_please' }).expect(400);
    const me = await agent.get('/api/auth/me').expect(200);
    expect((me.body as UserDTO).privacyMode).toBe('local_only');
  });

  it('requires a session for protected routes and answers unknown routes with JSON 404', async () => {
    await request(app).get('/api/documents').expect(401);
    await request(app).get('/api/system/status').expect(401);
    const res = await request(app).get('/api/nope').expect(404);
    expect(errorCode(res.body)).toBe('not_found');
    const health = await request(app).get('/api/health').expect(200);
    expect(health.body).toEqual({ ok: true, db: true });
  });

  describe('CSRF', () => {
    it('rejects a cookie-authenticated state change from a foreign Origin', async () => {
      const { agent } = await signup(app);
      const res = await agent
        .post('/api/conversations')
        .set('Origin', 'https://evil.example')
        .send({})
        .expect(403);
      expect(errorCode(res.body)).toBe('forbidden');
    });

    it('rejects a cookie-authenticated state change without Origin or Referer', async () => {
      const { agent } = await signup(app);
      await agent.post('/api/conversations').unset('Origin').send({}).expect(403);
    });

    it('accepts a matching Referer when Origin is absent', async () => {
      const { agent } = await signup(app);
      await agent.post('/api/conversations').unset('Origin').set('Referer', `${ORIGIN}/chat`).send({}).expect(201);
    });

    it('lets requests without a session cookie and without Origin through (e.g. curl signup)', async () => {
      await request(app)
        .post('/api/auth/signup')
        .send({ name: 'Curl', email: 'curl@example.com', password: PASSWORD })
        .expect(201);
    });

    it('never blocks safe methods', async () => {
      const { agent } = await signup(app);
      await agent.get('/api/auth/me').set('Origin', 'https://evil.example').expect(200);
    });
  });

  it('rate-limits login attempts per IP with a JSON 429', async () => {
    const limited = buildApp({}, { rateLimits: { auth: 2 } }).app;
    const body = { email: 'nobody@example.com', password: 'whatever-123' };
    await browser(limited).post('/api/auth/login').send(body).expect(401);
    await browser(limited).post('/api/auth/login').send(body).expect(401);
    const res = await browser(limited).post('/api/auth/login').send(body).expect(429);
    expect(errorCode(res.body)).toBe('rate_limited');
  });

  it('deletes the account (with typed confirmation) and everything that belongs to it', async () => {
    const { agent, user } = await signup(app);
    await agent.post('/api/conversations').send({ title: 'Mine' }).expect(201);
    await agent.delete('/api/auth/me').send({ confirm: 'nope' }).expect(400);
    const res = await agent.delete('/api/auth/me').send({ confirm: 'DELETE' }).expect(204);
    expect(String(res.headers['set-cookie'])).toMatch(/dc_session=;/);
    expect(await countRows('users', 'id = $1', [user.id])).toBe(0);
    expect(await countRows('sessions', 'user_id = $1', [user.id])).toBe(0);
    expect(await countRows('conversations', 'user_id = $1', [user.id])).toBe(0);
    await agent.get('/api/auth/me').expect(401);
  });

  it('rejects malformed JSON without leaking parser internals', async () => {
    const res = await browser(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": ')
      .expect(400);
    expect(res.body).toEqual({ error: { code: 'bad_request', message: 'The request body is not valid JSON.' } });
  });
});
