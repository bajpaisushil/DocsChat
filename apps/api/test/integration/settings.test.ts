import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  AiSettingsDTO,
  ApiErrorBody,
  LocalLlmDTO,
  ProviderKeyDTO,
  PullEvent,
  SystemStatusDTO,
  TestProviderKeyResponse,
} from '@docschat/shared';
import { config } from '../../src/config.js';
import { decryptSecret, resetMasterKeyCache, secretAad } from '../../src/lib/secrets.js';
import { loadUserLlmOptions } from '../../src/settings/ai-settings.js';
import { closeDatabase, resetDatabase, systemDb } from './helpers/db.js';
import { fakeChain } from './helpers/fakes.js';
import { buildApp, parseSse, signup, type SignedUp } from './helpers/http.js';

const chain = fakeChain();
const { app } = buildApp({ chain });
const KEY = 'sk-good-anthropic-test-key-a1B2';
let alice: SignedUp;
let bob: SignedUp;

beforeAll(async () => {
  // Use an in-memory master key: tests never write DATA_DIR/encryption.key.
  config.APP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  resetMasterKeyCache();
  await resetDatabase();
  alice = await signup(app, 'Alice');
  bob = await signup(app, 'Bob');
});
afterAll(async () => {
  resetMasterKeyCache();
  await closeDatabase();
});

describe('BYOK settings', () => {
  it('shows defaults before anything is saved', async () => {
    const res = await alice.agent.get('/api/settings/ai').expect(200);
    const body = res.body as AiSettingsDTO;
    expect(body.byokEnabled).toBe(true);
    expect(body.order).toEqual(config.llmOrder);
    expect(body.providers.map((p) => [p.provider, p.label, p.hasUserKey, p.last4])).toEqual([
      ['anthropic', 'Anthropic (Claude)', false, null],
      ['openai', 'OpenAI', false, null],
      ['xai', 'xAI (Grok)', false, null],
      ['groq', 'Groq', false, null],
    ]);
    expect(body.providers[0]).toMatchObject({
      defaultModel: config.ANTHROPIC_MODEL,
      suggestedModels: ['claude-opus-5-5', 'claude-sonnet-5-5'],
      model: null,
      updatedAt: null,
    });
  });

  it('tests a key before saving; a failing key is rejected with the provider message and not stored', async () => {
    const res = await alice.agent
      .put('/api/settings/ai/providers/anthropic')
      .send({ apiKey: 'sk-bad-key-0000' })
      .expect(400);
    expect((res.body as ApiErrorBody).error.message).toBe('Invalid API key.');
    const { rows } = await systemDb.query('SELECT 1 FROM user_api_keys WHERE user_id = $1', [alice.user.id]);
    expect(rows).toHaveLength(0);
  });

  it('stores the key encrypted (AAD-bound), returns only last4, and never echoes the key', async () => {
    const res = await alice.agent
      .put('/api/settings/ai/providers/anthropic')
      .send({ apiKey: KEY, model: 'claude-sonnet-5-5' })
      .expect(200);
    const dto = res.body as ProviderKeyDTO;
    expect(dto).toMatchObject({ provider: 'anthropic', hasUserKey: true, last4: '…a1B2', model: 'claude-sonnet-5-5' });
    expect(res.text).not.toContain(KEY);
    expect(chain.tested.at(-1)).toEqual({ provider: 'anthropic', credential: { apiKey: KEY, model: 'claude-sonnet-5-5' } });

    const { rows } = await systemDb.query<{ key_ciphertext: Buffer; key_last4: string }>(
      'SELECT key_ciphertext, key_last4 FROM user_api_keys WHERE user_id = $1 AND provider = $2',
      [alice.user.id, 'anthropic'],
    );
    const blob = rows[0]?.key_ciphertext;
    if (!blob) throw new Error('no ciphertext stored');
    expect(blob.includes(Buffer.from(KEY))).toBe(false);
    expect(blob.length).toBe(12 + 16 + Buffer.byteLength(KEY));
    expect(decryptSecret(blob, secretAad(alice.user.id, 'anthropic'))).toBe(KEY);
    expect(() => decryptSecret(blob, secretAad(bob.user.id, 'anthropic'))).toThrow();
    expect(() => decryptSecret(blob, secretAad(alice.user.id, 'openai'))).toThrow();

    const settings = await alice.agent.get('/api/settings/ai').expect(200);
    expect(settings.text).not.toContain(KEY);
    expect((settings.body as AiSettingsDTO).providers[0]?.updatedAt).not.toBeNull();

    const options = await loadUserLlmOptions(alice.user.id, 'standard');
    expect(options.userCredentials).toEqual({ anthropic: { apiKey: KEY, model: 'claude-sonnet-5-5' } });
  });

  it('ignores a ciphertext copied into another user row (wrong AAD fails to decrypt)', async () => {
    await systemDb.query(
      `INSERT INTO user_api_keys (user_id, provider, key_ciphertext, key_last4)
       SELECT $2, provider, key_ciphertext, key_last4 FROM user_api_keys WHERE user_id = $1 AND provider = 'anthropic'`,
      [alice.user.id, bob.user.id],
    );
    const options = await loadUserLlmOptions(bob.user.id, 'standard');
    expect(options.userCredentials).toBeUndefined();
    const test = await bob.agent.post('/api/settings/ai/providers/anthropic/test').send({}).expect(200);
    expect((test.body as TestProviderKeyResponse).ok).toBe(false);
    await bob.agent.delete('/api/settings/ai/providers/anthropic').expect(204);
  });

  it('changes only the model with the saved key (re-tested) and tests the saved key', async () => {
    const res = await alice.agent
      .put('/api/settings/ai/providers/anthropic')
      .send({ model: 'claude-haiku-5-5' })
      .expect(200);
    expect((res.body as ProviderKeyDTO).model).toBe('claude-haiku-5-5');
    expect(chain.tested.at(-1)?.credential).toEqual({ apiKey: KEY, model: 'claude-haiku-5-5' });

    const test = await alice.agent.post('/api/settings/ai/providers/anthropic/test').send({}).expect(200);
    expect(test.body).toEqual({ ok: true, message: 'Key works — claude-haiku-5-5 replied.', model: 'claude-haiku-5-5' });

    // Without a saved key the server key is tested.
    const server = await alice.agent.post('/api/settings/ai/providers/openai/test').send({}).expect(200);
    expect(chain.tested.at(-1)).toEqual({ provider: 'openai', credential: null });
    expect((server.body as TestProviderKeyResponse).ok).toBe(true);

    // Saving a model without any key is refused.
    await bob.agent.put('/api/settings/ai/providers/openai').send({ model: 'gpt-6.2-astra' }).expect(400);
    await alice.agent.put('/api/settings/ai/providers/gemini').send({ apiKey: KEY }).expect(404);
    await alice.agent
      .put('/api/settings/ai/providers/openai')
      .send({ apiKey: 'x'.repeat(513) })
      .expect(400);
  });

  it('reflects the user key in /api/system/status (keySource)', async () => {
    const res = await alice.agent.get('/api/system/status').expect(200);
    const status = res.body as SystemStatusDTO;
    expect(status.providers.find((p) => p.id === 'anthropic')?.keySource).toBe('user');
    expect(status.providers.find((p) => p.id === 'openai')?.keySource).toBe('server');
    expect(status).toMatchObject({
      deployment: 'local',
      embeddings: { provider: 'local', model: 'fake/hash-embedder', ready: true },
      reranker: { enabled: false, ready: false },
      limits: { maxUploadMb: config.MAX_UPLOAD_MB, allowedKinds: ['pdf', 'docx', 'txt', 'md', 'csv', 'xlsx'] },
    });
    expect(res.text).not.toContain(KEY);
    const bobStatus = (await bob.agent.get('/api/system/status').expect(200)).body as SystemStatusDTO;
    expect(bobStatus.providers.find((p) => p.id === 'anthropic')?.keySource).toBe('server');
  });

  it('deletes a key', async () => {
    await alice.agent.delete('/api/settings/ai/providers/anthropic').expect(204);
    const settings = (await alice.agent.get('/api/settings/ai').expect(200)).body as AiSettingsDTO;
    expect(settings.providers[0]).toMatchObject({ hasUserKey: false, last4: null, model: null });
    expect((await loadUserLlmOptions(alice.user.id, 'standard')).userCredentials).toBeUndefined();
  });

  it('reports BYOK as disabled (and refuses to save) when no master key can be obtained', async () => {
    const saved = { key: config.APP_ENCRYPTION_KEY, deployment: config.DEPLOYMENT };
    config.APP_ENCRYPTION_KEY = undefined;
    config.DEPLOYMENT = 'vercel'; // no generated key files on serverless
    resetMasterKeyCache();
    try {
      const settings = (await alice.agent.get('/api/settings/ai').expect(200)).body as AiSettingsDTO;
      expect(settings.byokEnabled).toBe(false);
      const res = await alice.agent.put('/api/settings/ai/providers/xai').send({ apiKey: 'sk-good-xai' }).expect(503);
      expect((res.body as ApiErrorBody).error.code).toBe('unavailable');
    } finally {
      config.APP_ENCRYPTION_KEY = saved.key;
      config.DEPLOYMENT = saved.deployment;
      resetMasterKeyCache();
    }
  });
});

describe('provider order', () => {
  it('saves a permutation of a subset and uses it for answers', async () => {
    const res = await alice.agent.put('/api/settings/ai/order').send({ order: ['ollama', 'anthropic'] }).expect(200);
    expect((res.body as AiSettingsDTO).order).toEqual(['ollama', 'anthropic']);
    expect((await loadUserLlmOptions(alice.user.id, 'local_only')).order).toEqual(['ollama', 'anthropic']);
    // Bob is unaffected.
    expect(((await bob.agent.get('/api/settings/ai').expect(200)).body as AiSettingsDTO).order).toEqual(config.llmOrder);
  });

  it.each([
    [['anthropic', 'anthropic']],
    [['gemini']],
    [[]],
    [['anthropic', 'openai', 'xai', 'ollama', 'extractive']],
    ['anthropic'],
  ])('rejects %j', async (order) => {
    const res = await alice.agent.put('/api/settings/ai/order').send({ order }).expect(400);
    expect((res.body as ApiErrorBody).error.code).toBe('validation_failed');
  });
});

describe('local model admin', () => {
  it('streams a pull of an offered model as SSE and refuses models that are not offered', async () => {
    const res = await alice.agent.post('/api/system/local-model/pull').send({ model: 'llama3.2:3b' }).expect(200);
    const events = parseSse<PullEvent>(res.text);
    expect(events.map((e) => e.type)).toEqual(['progress', 'progress', 'done']);
    await alice.agent.post('/api/system/local-model/pull').send({ model: 'evil/model:latest' }).expect(400);
  });

  it('sets an installed model active and refuses one that is not installed', async () => {
    const res = await alice.agent.post('/api/system/local-model/active').send({ model: 'llama3.2:3b' }).expect(200);
    expect((res.body as LocalLlmDTO).activeModel).toBe('llama3.2:3b');
    await alice.agent.post('/api/system/local-model/active').send({ model: 'mistral:7b' }).expect(400);
  });

  it('forbids pulls when model installation is disabled', async () => {
    config.ALLOW_MODEL_INSTALL = false;
    try {
      await alice.agent.post('/api/system/local-model/pull').send({ model: 'qwen2.5:3b' }).expect(403);
    } finally {
      config.ALLOW_MODEL_INSTALL = true;
    }
  });
});

describe('Groq keys', () => {
  it('stores a Groq key (migration 002 widened the provider check) and keeps it apart from xAI', async () => {
    const groqKey = 'sk-good-groq-0000wxyz'; // the fake chain accepts keys that start with sk-good
    const res = await alice.agent.put('/api/settings/ai/providers/groq').send({ apiKey: groqKey }).expect(200);
    expect(res.body as ProviderKeyDTO).toMatchObject({
      provider: 'groq',
      label: 'Groq',
      hasUserKey: true,
      last4: '…wxyz',
      defaultModel: config.GROQ_MODEL,
    });
    expect(res.text).not.toContain(groqKey);

    const settings = (await alice.agent.get('/api/settings/ai').expect(200)).body as AiSettingsDTO;
    expect(settings.providers.find((p) => p.provider === 'xai')).toMatchObject({ hasUserKey: false });
    await alice.agent.delete('/api/settings/ai/providers/groq').expect(204);
  });
});
