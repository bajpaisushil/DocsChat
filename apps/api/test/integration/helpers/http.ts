import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import type { CreateUploadResponse, UserDTO } from '@docschat/shared';
import { createApp, type AppOptions } from '../../../src/app.js';
import { config } from '../../../src/config.js';
import type { AppDeps } from '../../../src/deps-types.js';
import { runOneJob } from '../../../src/jobs/runner.js';
import { resetMasterKeyCache } from '../../../src/lib/secrets.js';
import { fakeDeps } from './fakes.js';

export const ORIGIN = config.appOrigins[0] ?? 'http://localhost:3000';
export const PASSWORD = 'correct horse battery staple';

export type Agent = ReturnType<typeof request.agent>;

/**
 * Tests use an in-memory BYOK master key so they never generate DATA_DIR/encryption.key inside
 * the repository.
 */
export function useTestEncryptionKey(): void {
  if (!config.APP_ENCRYPTION_KEY) {
    config.APP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    resetMasterKeyCache();
  }
}

export function buildApp(overrides: Partial<AppDeps> = {}, options: AppOptions = {}): { app: Express; deps: AppDeps } {
  useTestEncryptionKey();
  const deps = fakeDeps(overrides);
  return { app: createApp(deps, options), deps };
}

/** A cookie-keeping client that behaves like the browser app (sends our Origin). */
export function browser(app: Express): Agent {
  return request.agent(app).set('Origin', ORIGIN);
}

export interface SignedUp {
  agent: Agent;
  user: UserDTO;
  email: string;
}

export async function signup(app: Express, name = 'Test User'): Promise<SignedUp> {
  const agent = browser(app);
  const email = `user-${randomUUID().slice(0, 8)}@example.com`;
  const res = await agent.post('/api/auth/signup').send({ name, email, password: PASSWORD });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${res.text}`);
  return { agent, user: res.body as UserDTO, email };
}

export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export interface UploadResult {
  created: CreateUploadResponse;
  completeStatus: number;
  completeBody: unknown;
}

/** create → PUT every part → complete, like the browser does. */
export async function uploadFile(
  agent: Agent,
  filename: string,
  content: Buffer,
  opts: { documentId?: string; skipParts?: number[] } = {},
): Promise<UploadResult> {
  const created = await agent.post('/api/uploads').send({
    filename,
    sizeBytes: content.length,
    mimeType: 'text/plain',
    sha256: sha256Hex(content),
    ...(opts.documentId ? { documentId: opts.documentId } : {}),
  });
  if (created.status !== 201) throw new Error(`create upload failed: ${created.status} ${created.text}`);
  const up = created.body as CreateUploadResponse;
  for (let i = 0; i < up.totalParts; i++) {
    if (opts.skipParts?.includes(i)) continue;
    const part = content.subarray(i * up.partSize, (i + 1) * up.partSize);
    const res = await agent
      .put(`/api/uploads/${up.uploadId}/parts/${i}`)
      .set('Content-Type', 'application/octet-stream')
      .send(part);
    if (res.status !== 204) throw new Error(`part ${i} failed: ${res.status} ${res.text}`);
  }
  const done = await agent.post(`/api/uploads/${up.uploadId}/complete`);
  return { created: up, completeStatus: done.status, completeBody: done.body as unknown };
}

/** Runs queued jobs to completion with the given (fake) deps; returns how many were processed. */
export async function drainJobs(deps: AppDeps): Promise<number> {
  let n = 0;
  while ((await runOneJob(deps, { workerId: 'test-worker' })) === 'processed') n++;
  return n;
}

/** SSE body → parsed `data:` frames. */
export function parseSse<E>(text: string): E[] {
  return text
    .split('\n\n')
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as E);
}

export function textFile(body: string): Buffer {
  return Buffer.from(body, 'utf8');
}
