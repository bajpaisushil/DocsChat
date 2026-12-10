import type {
  AiSettingsDTO,
  CloudProviderId,
  LlmProviderId,
  PrivacyMode,
  ProviderKeyDTO,
  SaveProviderKeyRequest,
  TestProviderKeyRequest,
  TestProviderKeyResponse,
} from '@docschat/shared';
import { z } from 'zod';
import { config } from '../config.js';
import { withTenant, type TenantTx } from '../db/pool.js';
import { badRequest, unavailable } from '../lib/errors.js';
import { decryptSecret, encryptSecret, isByokEnabled, keyLast4, secretAad } from '../lib/secrets.js';
import type { ChainOptions, LlmChain, ProviderCredential } from '../llm/types.js';
import { logger } from '../logger.js';

/**
 * Per-user AI settings: bring-your-own keys (encrypted at rest, never returned) and the preferred
 * provider order. Keys are decrypted only in memory, per request, to build ChainOptions.
 */

export const CLOUD_PROVIDERS: readonly CloudProviderId[] = ['anthropic', 'openai', 'xai', 'groq'];
export const LLM_PROVIDERS: readonly LlmProviderId[] = ['anthropic', 'openai', 'xai', 'groq', 'ollama'];

const KEY_LABELS: Record<CloudProviderId, string> = {
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI',
  xai: 'xAI (Grok)',
  groq: 'Groq',
};

export const MAX_API_KEY_LENGTH = 512;

export type LlmOptions = Omit<ChainOptions, 'signal'>;

export function isCloudProvider(value: string): value is CloudProviderId {
  return (CLOUD_PROVIDERS as readonly string[]).includes(value);
}

// Exhaustive switches on purpose: adding a provider must fail to compile here, not borrow another's settings.
export function serverDefaultModel(provider: CloudProviderId): string {
  switch (provider) {
    case 'anthropic':
      return config.ANTHROPIC_MODEL;
    case 'openai':
      return config.OPENAI_MODEL;
    case 'xai':
      return config.XAI_MODEL;
    case 'groq':
      return config.GROQ_MODEL;
  }
}

export function serverKeyAvailable(provider: CloudProviderId): boolean {
  switch (provider) {
    case 'anthropic':
      return Boolean(config.ANTHROPIC_API_KEY);
    case 'openai':
      return Boolean(config.OPENAI_API_KEY);
    case 'xai':
      return Boolean(config.XAI_API_KEY);
    case 'groq':
      return Boolean(config.GROQ_API_KEY);
  }
}

/** Drops unknown ids and duplicates; null when nothing usable is left. */
export function sanitizeOrder(order: readonly string[] | null | undefined): LlmProviderId[] | null {
  if (!order) return null;
  const out: LlmProviderId[] = [];
  for (const id of order) {
    const match = LLM_PROVIDERS.find((p) => p === id);
    if (match && !out.includes(match)) out.push(match);
  }
  return out.length ? out : null;
}

/** PUT /api/settings/ai/order: a permutation of a (non-empty) subset of the generation providers. */
export const providerOrderSchema = z
  .array(z.enum(['anthropic', 'openai', 'xai', 'groq', 'ollama']))
  .min(1, 'Choose at least one provider')
  .max(LLM_PROVIDERS.length)
  .refine((ids) => new Set(ids).size === ids.length, 'Each provider may appear only once');

const modelField = z
  .string()
  .trim()
  .max(200, 'Model id is too long')
  .nullable()
  .optional()
  .transform((m) => (m === '' ? null : m));

export const saveProviderKeySchema = z.object({
  apiKey: z.string().trim().min(1, 'Enter an API key').max(MAX_API_KEY_LENGTH, 'That key is too long').optional(),
  model: modelField,
}) satisfies z.ZodType<SaveProviderKeyRequest, unknown>;

export const testProviderKeySchema = saveProviderKeySchema satisfies z.ZodType<TestProviderKeyRequest, unknown>;

interface KeyRow {
  provider: CloudProviderId;
  key_ciphertext: Buffer | null;
  key_last4: string | null;
  model: string | null;
  updated_at: Date;
}

async function loadKeyRows(tx: TenantTx): Promise<KeyRow[]> {
  const { rows } = await tx.query<KeyRow>(
    'SELECT provider, key_ciphertext, key_last4, model, updated_at FROM user_api_keys ORDER BY provider',
  );
  return rows;
}

async function loadOrder(tx: TenantTx): Promise<string[] | null> {
  const { rows } = await tx.query<{ provider_order: string[] }>('SELECT provider_order FROM user_ai_settings');
  return rows[0]?.provider_order ?? null;
}

function tryDecrypt(userId: string, row: KeyRow): string | null {
  if (!row.key_ciphertext || !isByokEnabled()) return null;
  try {
    return decryptSecret(row.key_ciphertext, secretAad(userId, row.provider));
  } catch {
    // Wrong AAD (row copied), tampered blob or a changed master key. Never log key material.
    logger.warn({ provider: row.provider }, 'a stored API key could not be decrypted and is ignored');
    return null;
  }
}

/**
 * The user's generation options: privacy mode, own keys (decrypted in memory) and provider order.
 * Used by chat answers and by document overviews in the ingestion pipeline.
 */
export async function loadUserLlmOptions(userId: string, privacyMode: PrivacyMode): Promise<LlmOptions> {
  const { keys, order } = await withTenant(userId, async (tx) => ({
    keys: await loadKeyRows(tx),
    order: await loadOrder(tx),
  }));
  const options: LlmOptions = { privacyMode };
  const credentials: Partial<Record<CloudProviderId, ProviderCredential>> = {};
  for (const row of keys) {
    const apiKey = tryDecrypt(userId, row);
    if (apiKey) credentials[row.provider] = { apiKey, model: row.model };
  }
  if (Object.keys(credentials).length > 0) options.userCredentials = credentials;
  const cleanOrder = sanitizeOrder(order);
  if (cleanOrder) options.order = cleanOrder;
  return options;
}

function toProviderKeyDTO(
  provider: CloudProviderId,
  row: KeyRow | undefined,
  suggestedModels: Record<CloudProviderId, string[]>,
): ProviderKeyDTO {
  const hasUserKey = Boolean(row?.key_ciphertext);
  return {
    provider,
    label: KEY_LABELS[provider],
    hasUserKey,
    last4: hasUserKey && row?.key_last4 ? `…${row.key_last4}` : null,
    model: row?.model ?? null,
    defaultModel: serverDefaultModel(provider),
    suggestedModels: [...suggestedModels[provider]],
    serverKeyAvailable: serverKeyAvailable(provider),
    updatedAt: row ? row.updated_at.toISOString() : null,
  };
}

export async function getAiSettings(
  userId: string,
  suggestedModels: Record<CloudProviderId, string[]>,
): Promise<AiSettingsDTO> {
  const { keys, order } = await withTenant(userId, async (tx) => ({
    keys: await loadKeyRows(tx),
    order: await loadOrder(tx),
  }));
  return {
    byokEnabled: isByokEnabled(),
    providers: CLOUD_PROVIDERS.map((p) =>
      toProviderKeyDTO(
        p,
        keys.find((k) => k.provider === p),
        suggestedModels,
      ),
    ),
    order: sanitizeOrder(order) ?? [...config.llmOrder],
  };
}

const BYOK_DISABLED_MESSAGE =
  'Using your own API keys is turned off on this server because no encryption key is configured (APP_ENCRYPTION_KEY).';

async function loadKeyRow(userId: string, provider: CloudProviderId): Promise<KeyRow | undefined> {
  return withTenant(userId, async (tx) => {
    const { rows } = await tx.query<KeyRow>(
      'SELECT provider, key_ciphertext, key_last4, model, updated_at FROM user_api_keys WHERE provider = $1',
      [provider],
    );
    return rows[0];
  });
}

/**
 * Saves (or re-models) the user's key. The key is tested with a tiny real request first; a failing
 * key is rejected with the provider's message and nothing is stored.
 */
export async function saveProviderKey(
  userId: string,
  provider: CloudProviderId,
  input: z.infer<typeof saveProviderKeySchema>,
  chain: LlmChain,
  suggestedModels: Record<CloudProviderId, string[]>,
): Promise<ProviderKeyDTO> {
  if (!isByokEnabled()) throw unavailable(BYOK_DISABLED_MESSAGE);
  const existing = await loadKeyRow(userId, provider);
  const model = input.model === undefined ? (existing?.model ?? null) : input.model;
  let apiKey: string | null = input.apiKey ?? null;
  if (!apiKey && existing) {
    apiKey = tryDecrypt(userId, existing);
    if (!apiKey && existing.key_ciphertext) throw badRequest('Your saved key can no longer be read. Please enter it again.');
  }
  if (!apiKey) throw badRequest('Enter an API key to save.');

  const result = await chain.testCredential(provider, { apiKey, model });
  if (!result.ok) throw badRequest(result.message || 'That key did not work.');

  const blob = encryptSecret(apiKey, secretAad(userId, provider));
  const row = await withTenant(userId, async (tx) => {
    const { rows } = await tx.query<KeyRow>(
      `INSERT INTO user_api_keys (user_id, provider, key_ciphertext, key_last4, model)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, provider) DO UPDATE
         SET key_ciphertext = EXCLUDED.key_ciphertext, key_last4 = EXCLUDED.key_last4,
             model = EXCLUDED.model, updated_at = now()
       RETURNING provider, key_ciphertext, key_last4, model, updated_at`,
      [userId, provider, blob, keyLast4(apiKey), model],
    );
    return rows[0];
  });
  return toProviderKeyDTO(provider, row, suggestedModels);
}

export async function testProviderKey(
  userId: string,
  provider: CloudProviderId,
  input: z.infer<typeof testProviderKeySchema>,
  chain: LlmChain,
): Promise<TestProviderKeyResponse> {
  if (input.apiKey) {
    if (!isByokEnabled()) throw unavailable(BYOK_DISABLED_MESSAGE);
    return chain.testCredential(provider, { apiKey: input.apiKey, model: input.model ?? null });
  }
  const existing = await loadKeyRow(userId, provider);
  if (existing?.key_ciphertext) {
    const apiKey = tryDecrypt(userId, existing);
    const model = input.model === undefined ? existing.model : input.model;
    if (!apiKey) {
      return {
        ok: false,
        message: 'Your saved key can no longer be read. Please enter it again.',
        model: model ?? serverDefaultModel(provider),
      };
    }
    return chain.testCredential(provider, { apiKey, model });
  }
  // No user key: test the server's key (always with the server's model).
  return chain.testCredential(provider, null);
}

export async function deleteProviderKey(userId: string, provider: CloudProviderId): Promise<void> {
  await withTenant(userId, async (tx) => {
    await tx.query('DELETE FROM user_api_keys WHERE provider = $1', [provider]);
  });
}

export async function saveProviderOrder(userId: string, order: LlmProviderId[]): Promise<void> {
  await withTenant(userId, async (tx) => {
    await tx.query(
      `INSERT INTO user_ai_settings (user_id, provider_order) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET provider_order = EXCLUDED.provider_order, updated_at = now()`,
      [userId, order],
    );
  });
}
