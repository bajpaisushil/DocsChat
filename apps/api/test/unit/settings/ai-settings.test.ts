import { describe, expect, it } from 'vitest';
import { config } from '../../../src/config.js';
import {
  CLOUD_PROVIDERS,
  isCloudProvider,
  providerOrderSchema,
  sanitizeOrder,
  saveProviderKeySchema,
  serverDefaultModel,
} from '../../../src/settings/ai-settings.js';

describe('provider order validation', () => {
  it('accepts permutations of non-empty subsets', () => {
    expect(providerOrderSchema.parse(['ollama', 'anthropic'])).toEqual(['ollama', 'anthropic']);
    expect(providerOrderSchema.parse(['xai', 'openai', 'anthropic', 'ollama'])).toHaveLength(4);
  });

  it.each([[[]], [['anthropic', 'anthropic']], [['gemini']], [['extractive']], [null]])('rejects %j', (order) => {
    expect(providerOrderSchema.safeParse(order).success).toBe(false);
  });

  it('sanitises stored orders', () => {
    expect(sanitizeOrder(['openai', 'bogus', 'openai', 'ollama'])).toEqual(['openai', 'ollama']);
    expect(sanitizeOrder(['bogus'])).toBeNull();
    expect(sanitizeOrder(null)).toBeNull();
  });
});

describe('provider keys', () => {
  it('knows the cloud providers and their server defaults', () => {
    expect(CLOUD_PROVIDERS).toEqual(['anthropic', 'openai', 'xai', 'groq']);
    expect(isCloudProvider('ollama')).toBe(false);
    expect(isCloudProvider('groq')).toBe(true);
    expect(serverDefaultModel('anthropic')).toBe(config.ANTHROPIC_MODEL);
    expect(serverDefaultModel('xai')).toBe(config.XAI_MODEL);
    // Groq must not borrow xAI's settings (the names are easy to mix up).
    expect(serverDefaultModel('groq')).toBe(config.GROQ_MODEL);
    expect(serverDefaultModel('groq')).not.toBe(config.XAI_MODEL);
  });

  it('validates key requests (trimmed, ≤ 512 chars; empty model = default)', () => {
    expect(saveProviderKeySchema.parse({ apiKey: '  sk-abc  ', model: '' })).toEqual({ apiKey: 'sk-abc', model: null });
    expect(saveProviderKeySchema.parse({ model: 'gpt-6.2-astra' })).toEqual({ model: 'gpt-6.2-astra' });
    expect(saveProviderKeySchema.safeParse({ apiKey: 'x'.repeat(513) }).success).toBe(false);
    expect(saveProviderKeySchema.safeParse({ apiKey: '   ' }).success).toBe(false);
  });
});
