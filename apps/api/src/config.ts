import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/**
 * Central, validated configuration. Every env var the API/worker reads is declared here.
 * Local dev loads the repo-root `.env`; Docker and Vercel inject env vars directly.
 */

const here = dirname(fileURLToPath(import.meta.url)); // apps/api/src or apps/api/dist
const repoRoot = resolve(here, '..', '..', '..');

for (const candidate of [resolve(process.cwd(), '.env'), resolve(repoRoot, '.env')]) {
  if (existsSync(candidate)) {
    // Does not override variables that are already set in the environment.
    process.loadEnvFile(candidate);
    break;
  }
}

/** Treat empty strings as "unset" so `FOO=` in .env behaves like a missing variable. */
const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const str = () => z.preprocess(emptyToUndefined, z.string().optional());
const bool = (dflt: boolean) =>
  z.preprocess(
    emptyToUndefined,
    z
      .enum(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off'])
      .optional()
      .transform((v) => (v === undefined ? dflt : ['true', '1', 'yes', 'on'].includes(v))),
  );
const num = (dflt: number) => z.preprocess(emptyToUndefined, z.coerce.number().default(dflt));

const EnvSchema = z.object({
  NODE_ENV: z.preprocess(emptyToUndefined, z.enum(['development', 'production', 'test']).default('development')),
  PORT: num(4000),
  LOG_LEVEL: z.preprocess(emptyToUndefined, z.string().default('info')),

  /** Where this instance runs — drives defaults such as local-LLM availability. */
  DEPLOYMENT: z.preprocess(emptyToUndefined, z.enum(['docker', 'vercel', 'local']).default('local')),
  /** worker = a separate long-running worker process drains jobs; inline = the API drains jobs itself (serverless). */
  JOB_RUNNER: z.preprocess(emptyToUndefined, z.enum(['worker', 'inline']).default('worker')),

  DATABASE_URL: z.preprocess(
    emptyToUndefined,
    z.string().default('postgres://docschat:docschat@localhost:5432/docschat'),
  ),

  /** Comma-separated list of browser origins allowed to make state-changing requests. */
  APP_ORIGIN: z.preprocess(emptyToUndefined, z.string().default('http://localhost:3000')),
  COOKIE_SECURE: bool(false),
  SESSION_TTL_DAYS: num(30),

  MAX_UPLOAD_MB: num(50),

  // ---- Generation providers (tried in LLM_ORDER; any can be absent) ----
  LLM_ORDER: z.preprocess(emptyToUndefined, z.string().default('anthropic,openai,xai,groq,ollama')),
  ANTHROPIC_API_KEY: str(),
  ANTHROPIC_MODEL: z.preprocess(emptyToUndefined, z.string().default('claude-opus-5-5')),
  ANTHROPIC_EFFORT: z.preprocess(
    emptyToUndefined,
    z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
  ),
  OPENAI_API_KEY: str(),
  OPENAI_MODEL: z.preprocess(emptyToUndefined, z.string().default('gpt-6.2-sol')),
  OPENAI_BASE_URL: str(),
  XAI_API_KEY: str(),
  XAI_MODEL: z.preprocess(emptyToUndefined, z.string().default('grok-4.7')),
  XAI_BASE_URL: z.preprocess(emptyToUndefined, z.string().default('https://api.x.ai/v1')),
  /** Groq (groq.com) serves open models behind an OpenAI-compatible Responses API. Not xAI's Grok. */
  GROQ_API_KEY: str(),
  GROQ_MODEL: z.preprocess(emptyToUndefined, z.string().default('openai/gpt-oss-120b')),
  GROQ_BASE_URL: z.preprocess(emptyToUndefined, z.string().default('https://api.groq.com/openai/v1')),
  /**
   * Groq's free tier allows 8,000 tokens a minute per model and counts the requested output budget
   * against it. When true, Groq gets the compact prompt and a 2,000-token output budget, so a
   * question fits in the allowance. Set to false on a paid tier.
   */
  GROQ_FREE_TIER: bool(true),
  /**
   * Free tier only: the model for summaries, query rewrites and titles. Each Groq model has its own
   * per-minute allowance, so background work on a second model does not slow down answers.
   */
  GROQ_AUX_MODEL: z.preprocess(emptyToUndefined, z.string().default('openai/gpt-oss-20b')),
  /**
   * Models to answer with when GROQ_MODEL has used up its allowance for longer than a short wait
   * covers (the free tier also has a daily token budget per model), in order. "none" turns it off.
   */
  GROQ_FALLBACK_MODELS: z.preprocess(emptyToUndefined, z.string().default('openai/gpt-oss-20b,qwen/qwen3.8-27b')),
  LOCAL_LLM_ENABLED: bool(true),
  OLLAMA_URL: z.preprocess(emptyToUndefined, z.string().default('http://localhost:11434')),
  OLLAMA_MODEL: z.preprocess(emptyToUndefined, z.string().default('qwen2.5:3b')),
  ALLOW_MODEL_INSTALL: bool(true),

  // ---- Retrieval models (local by default: documents never leave the server to be embedded) ----
  EMBEDDINGS_PROVIDER: z.preprocess(emptyToUndefined, z.enum(['local', 'openai']).default('local')),
  EMBEDDING_MODEL: z.preprocess(emptyToUndefined, z.string().default('Xenova/bge-small-en-v1.5')),
  OPENAI_EMBEDDING_MODEL: z.preprocess(emptyToUndefined, z.string().default('text-embedding-3-small')),
  RERANK_ENABLED: bool(true),
  RERANKER_MODEL: z.preprocess(emptyToUndefined, z.string().default('Xenova/ms-marco-MiniLM-L-6-v2')),
  MODEL_CACHE_DIR: z.preprocess(emptyToUndefined, z.string().default(resolve(repoRoot, '.models'))),
  /** false = never download models at runtime (they must be baked into the image). */
  ALLOW_REMOTE_MODELS: bool(true),

  // ---- OCR for scanned PDFs ----
  OCR_ENABLED: bool(true),
  OCR_MAX_PAGES: num(40),

  // ---- Bring-your-own-key (per-user API keys) ----
  BYOK_ENABLED: bool(true),
  /**
   * 32-byte key (base64 or hex) used to encrypt users' API keys (AES-256-GCM). If unset, a random
   * key is generated once and stored at DATA_DIR/encryption.key (mode 0600). On Vercel it must be set.
   */
  APP_ENCRYPTION_KEY: str(),
  /** Writable directory for small server-local state (the generated encryption key). */
  DATA_DIR: z.preprocess(emptyToUndefined, z.string().default(resolve(repoRoot, '.data'))),
});

type LlmId = 'anthropic' | 'openai' | 'xai' | 'groq' | 'ollama';
const LLM_IDS: readonly LlmId[] = ['anthropic', 'openai', 'xai', 'groq', 'ollama'];

export type AppConfig = z.infer<typeof EnvSchema> & {
  appOrigins: string[];
  llmOrder: LlmId[];
  /** GROQ_FALLBACK_MODELS as a list (empty when set to "none"). */
  groqFallbackModels: string[];
  maxUploadBytes: number;
  isProduction: boolean;
  repoRoot: string;
};

function load(): AppConfig {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const env = parsed.data;
  const llmOrder = [
    ...new Set(
      env.LLM_ORDER.split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s): s is LlmId => (LLM_IDS as readonly string[]).includes(s)),
    ),
  ];
  return {
    ...env,
    // Vercel can't run Ollama; never advertise it there.
    LOCAL_LLM_ENABLED: env.DEPLOYMENT === 'vercel' ? false : env.LOCAL_LLM_ENABLED,
    appOrigins: env.APP_ORIGIN.split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
    llmOrder: llmOrder.length ? llmOrder : [...LLM_IDS],
    groqFallbackModels: env.GROQ_FALLBACK_MODELS.split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '' && s.toLowerCase() !== 'none'),
    maxUploadBytes: Math.round(env.MAX_UPLOAD_MB * 1024 * 1024),
    isProduction: env.NODE_ENV === 'production',
    repoRoot,
  };
}

export const config: AppConfig = load();
