import type { CloudProviderId, LlmProviderId, ProviderId } from '@docschat/shared';

/** Display names for providers (settings screen, key-test messages). */
export const PROVIDER_LABELS: Record<ProviderId, string> = {
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI',
  xai: 'xAI (Grok)',
  groq: 'Groq',
  ollama: 'Local model (Ollama)',
  browser: 'Model in your browser',
  extractive: 'Passages only',
};

/** Curated model ids offered in the bring-your-own-key model picker (users may type any id). */
export const SUGGESTED_MODELS: Record<CloudProviderId, string[]> = {
  anthropic: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  openai: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna'],
  xai: ['grok-4.7', 'grok-4.3', 'grok-4.20-0309-reasoning'],
  groq: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
};

/**
 * Claude ids we can name. Includes the models a server-side refusal fallback can hand over to,
 * so "Answered by" stays readable when the API reports a different serving model.
 */
const CLAUDE_LABELS: Readonly<Record<string, string>> = {
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-haiku-5-5': 'Claude Haiku 5.5',
  'claude-fable-5-2': 'Claude Fable 5.2',
  'claude-fable-5-1': 'Claude Fable 5.1',
  'claude-fable-5': 'Claude Fable 5',
  'claude-opus-5': 'Claude Opus 5',
  'claude-opus-4-8': 'Claude Opus 4.8',
  'claude-opus-4-7': 'Claude Opus 4.7',
  'claude-opus-4-6': 'Claude Opus 4.6',
  'claude-sonnet-5': 'Claude Sonnet 5',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  'claude-haiku-4-5': 'Claude Haiku 4.5',
};

/** Human label for a provider + model id, e.g. "Claude Opus 5.5", "OpenAI gpt-6.2-sol", "qwen2.5:3b (local)". */
export function modelLabel(provider: LlmProviderId, model: string): string {
  const id = model.trim();
  switch (provider) {
    case 'anthropic':
      return CLAUDE_LABELS[id] ?? id;
    case 'openai':
      return `OpenAI ${id}`;
    case 'xai':
      return /^grok-/i.test(id) ? `Grok ${id.slice(5)}` : `Grok ${id}`;
    case 'groq':
      // Groq ids carry the model's publisher ("openai/gpt-oss-120b"); the label keeps just the model.
      return `${id.slice(id.lastIndexOf('/') + 1)} (Groq)`;
    case 'ollama':
      return `${id} (local)`;
  }
}

/**
 * Label for the model that actually served a response. A provider may answer with a dated
 * snapshot of the requested alias (keep the familiar label) or, after Claude's server-side
 * refusal fallback, with a different model (name that one).
 */
export function servedModelLabel(provider: LlmProviderId, requested: string, served: string): string {
  const want = requested.trim();
  const got = served.trim();
  if (!got || got === want) return modelLabel(provider, want);
  if (provider === 'anthropic' && CLAUDE_LABELS[got]) return CLAUDE_LABELS[got];
  if (got.startsWith(`${want}-`)) return modelLabel(provider, want);
  return modelLabel(provider, got);
}
