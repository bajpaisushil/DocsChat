import type { LocalLlmDTO, LocalModelOption, PullEvent } from '@docschat/shared';
import { config } from '../config.js';
import { systemDb } from '../db/pool.js';
import { logger } from '../logger.js';
import { isAbortLike } from './errors.js';
import { fetchOllamaTags, invalidateOllamaTags, isModelInstalled, normalizeBaseUrl, readNdjson } from './ollama.js';

/** Small models that answer from retrieved passages on a CPU-only server. Offered in Settings. */
export const LOCAL_MODEL_OPTIONS: LocalModelOption[] = [
  {
    name: 'qwen2.5:1.5b',
    label: 'Qwen 2.5 (1.5B)',
    sizeLabel: 'about 1.0 GB',
    description: 'Fastest. Good for short, simple questions on small servers.',
    recommended: false,
  },
  {
    name: 'qwen2.5:3b',
    label: 'Qwen 2.5 (3B)',
    sizeLabel: 'about 1.9 GB',
    description: 'Recommended. The best balance of speed and answer quality.',
    recommended: true,
  },
  {
    name: 'llama3.2:3b',
    label: 'Llama 3.2 (3B)',
    sizeLabel: 'about 2.0 GB',
    description: 'A solid alternative with a different writing style.',
    recommended: false,
  },
  {
    name: 'qwen2.5:7b',
    label: 'Qwen 2.5 (7B)',
    sizeLabel: 'about 4.7 GB',
    description: 'Best quality, but slower. Needs about 8 GB of RAM.',
    recommended: false,
  },
];

const ACTIVE_MODEL_KEY = 'local_llm_model';
const ACTIVE_MODEL_TTL_MS = 10_000;

let activeModelCache: { at: number; model: string } | null = null;

/** Is the Ollama server answering? (Fresh check, 2 s timeout.) */
export async function ollamaReachable(baseUrl: string = config.OLLAMA_URL): Promise<boolean> {
  return (await fetchOllamaTags(baseUrl, { maxAgeMs: 0 })) !== null;
}

/** Names of the installed local models ([] when the server is unreachable). */
export async function listInstalledModels(baseUrl: string = config.OLLAMA_URL): Promise<string[]> {
  return (await fetchOllamaTags(baseUrl, { maxAgeMs: 0 })) ?? [];
}

/** The last known active model without touching the database (for labels before the first lookup). */
export function peekActiveLocalModel(): string {
  return activeModelCache?.model ?? config.OLLAMA_MODEL;
}

/**
 * The server-wide active local model: app_settings['local_llm_model'], else OLLAMA_MODEL.
 * Cached for 10 s. Never throws: if the database cannot be read the default is used.
 */
export async function getActiveLocalModel(): Promise<string> {
  if (activeModelCache && Date.now() - activeModelCache.at < ACTIVE_MODEL_TTL_MS) return activeModelCache.model;
  let model = activeModelCache?.model ?? config.OLLAMA_MODEL;
  try {
    const { rows } = await systemDb.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [
      ACTIVE_MODEL_KEY,
    ]);
    const value = rows[0]?.value;
    model = typeof value === 'string' && value.trim() ? value.trim() : config.OLLAMA_MODEL;
  } catch {
    logger.warn({ setting: ACTIVE_MODEL_KEY }, 'could not read the active local model; using the last known one');
  }
  activeModelCache = { at: Date.now(), model };
  return model;
}

/** Makes `model` the active local model for the whole server (callers check it is installed). */
export async function setActiveLocalModel(model: string): Promise<void> {
  const name = model.trim();
  if (!name) throw new Error('setActiveLocalModel: empty model name');
  await systemDb.query(
    `INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [ACTIVE_MODEL_KEY, JSON.stringify(name)],
  );
  activeModelCache = { at: Date.now(), model: name };
  invalidateOllamaTags();
}

/** Test hook: forget the cached active model. */
export function resetActiveLocalModelCache(): void {
  activeModelCache = null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Ollama error strings name models and hosts, never user content; keep them short and single-line. */
function pullErrorMessage(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return 'The download failed. Try again.';
  return `The download failed: ${text.length > 160 ? `${text.slice(0, 159)}…` : text}`;
}

/**
 * Downloads a model through Ollama (`POST /api/pull`, NDJSON progress). Progress is reported as
 * totals across all layers so a progress bar never jumps backwards between layers. Ends with
 * exactly one `done` or `error` event, except when `signal` aborts (the caller is gone).
 * Never throws.
 */
export async function pullModel(
  model: string,
  onEvent: (event: PullEvent) => void,
  signal?: AbortSignal,
  baseUrl: string = config.OLLAMA_URL,
): Promise<void> {
  const base = normalizeBaseUrl(baseUrl);
  const layers = new Map<string, { total: number; completed: number }>();
  let lastStatus = '';
  let lastPercent = -1;
  let succeeded = false;

  try {
    const res = await fetch(`${base}/api/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // `name` is the pre-0.5 spelling of `model`; sending both works on every version.
      body: JSON.stringify({ model, name: model, stream: true }),
      signal: signal ?? null,
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      onEvent({ type: 'error', message: `The local model server refused the download (HTTP ${res.status}).` });
      return;
    }

    for await (const line of readNdjson(res.body)) {
      if (typeof line.error === 'string') {
        onEvent({ type: 'error', message: pullErrorMessage(line.error) });
        return;
      }
      const status = typeof line.status === 'string' ? line.status : '';
      if (status === 'success') {
        succeeded = true;
        break;
      }
      const total = asNumber(line.total);
      if (typeof line.digest === 'string' && total !== null) {
        layers.set(line.digest, { total, completed: Math.min(asNumber(line.completed) ?? 0, total) });
      }
      let sumTotal = 0;
      let sumCompleted = 0;
      for (const layer of layers.values()) {
        sumTotal += layer.total;
        sumCompleted += layer.completed;
      }
      const percent = sumTotal > 0 ? Math.floor((sumCompleted / sumTotal) * 100) : -1;
      // Ollama reports progress many times a second; forward only visible changes.
      if (status === lastStatus && percent === lastPercent) continue;
      lastStatus = status;
      lastPercent = percent;
      onEvent({
        type: 'progress',
        status: status.startsWith('pulling ') && sumTotal > 0 ? 'downloading' : status || 'working',
        completed: sumTotal > 0 ? sumCompleted : null,
        total: sumTotal > 0 ? sumTotal : null,
      });
    }
  } catch (err) {
    if (signal?.aborted || isAbortLike(err)) return;
    onEvent({ type: 'error', message: 'The local model server could not be reached. Check that it is running.' });
    return;
  }

  if (signal?.aborted) return;
  if (!succeeded) {
    onEvent({ type: 'error', message: 'The download stopped before it finished. Try again.' });
    return;
  }
  invalidateOllamaTags(base);
  await activateIfNoneUsable(model, base);
  onEvent({ type: 'done', model });
}

/** First install: if the active model is not installed, the one just downloaded becomes active. */
async function activateIfNoneUsable(model: string, base: string): Promise<void> {
  try {
    const installed = (await fetchOllamaTags(base, { maxAgeMs: 0 })) ?? [];
    const active = await getActiveLocalModel();
    if (!isModelInstalled(installed, active) && isModelInstalled(installed, model)) {
      await setActiveLocalModel(model);
    }
  } catch {
    logger.warn({ model }, 'could not auto-select the downloaded local model');
  }
}

export async function localLlmStatus(): Promise<LocalLlmDTO> {
  const enabled = config.LOCAL_LLM_ENABLED;
  const [installed, activeModel] = await Promise.all([
    enabled ? fetchOllamaTags(config.OLLAMA_URL, { maxAgeMs: 0 }) : Promise.resolve(null),
    getActiveLocalModel(),
  ]);
  return {
    enabled,
    reachable: installed !== null,
    activeModel,
    installedModels: installed ?? [],
    options: LOCAL_MODEL_OPTIONS.map((option) => ({ ...option })),
    allowInstall: config.ALLOW_MODEL_INSTALL,
  };
}
