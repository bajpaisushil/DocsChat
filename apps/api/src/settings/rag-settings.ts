import type {
  RagSettingKey,
  RagSettingLimit,
  RagSettingsDTO,
  RagSettingsValues,
  UpdateRagSettingsRequest,
} from '@docschat/shared';
import { z } from 'zod';
import { withTenant, type TenantTx } from '../db/pool.js';
import { CHUNK_DEFAULTS } from '../ingest/chunker.js';
import type { ChunkOptions } from '../ingest/types.js';
import { RETRIEVAL_TUNING } from '../rag/retrieve.js';

/**
 * Per-user search settings: the few retrieval variables a user may tune (Settings → Advanced).
 *
 * No row means "the defaults". The limits live here, not in the database, and are applied on the
 * way in (validation) and on the way out (clamping), so a stored value can never push the
 * pipeline outside the range it was tested with, even after the limits change.
 *
 * Deliberately NOT adjustable: the relevance gate that decides "not in your documents", the
 * verification of answers, and the total size of the prompt (which keeps small API tiers usable).
 */

export const RAG_DEFAULTS: Readonly<RagSettingsValues> = {
  chunkTokens: CHUNK_DEFAULTS.targetTokens,
  chunkOverlapTokens: CHUNK_DEFAULTS.overlapTokens,
  passagesPerAnswer: RETRIEVAL_TUNING.topK,
  searchDepth: RETRIEVAL_TUNING.fusedLimit,
};

/**
 * - chunkTokens stops at 500: the local embedding model reads at most 512 tokens of a passage,
 *   so anything longer would be searchable by keyword but only partly by meaning.
 * - searchDepth stops at 40: each search (by meaning, by keyword) contributes at most 40
 *   candidates, and every candidate compared in detail costs CPU time on each question.
 * - passagesPerAnswer stays between 3 and 10: fewer starves the answer, more dilutes it.
 * `step` is a hint for sliders; the API accepts any whole number inside min..max.
 */
export const RAG_LIMITS: Readonly<Record<RagSettingKey, Readonly<RagSettingLimit>>> = {
  chunkTokens: { min: 150, max: 500, step: 10 },
  chunkOverlapTokens: { min: 0, max: 200, step: 10 },
  passagesPerAnswer: { min: 3, max: 10, step: 1 },
  searchDepth: { min: 12, max: 40, step: 4 },
};

/** Overlap may be at most this share of the passage size (the chunker enforces the same rule). */
export const MAX_OVERLAP_SHARE = 0.5;

const LABELS: Readonly<Record<RagSettingKey, string>> = {
  chunkTokens: 'Passage size',
  chunkOverlapTokens: 'Overlap',
  passagesPerAnswer: 'Passages per answer',
  searchDepth: 'Search depth',
};

const KEYS = Object.keys(LABELS) as RagSettingKey[];

export function maxOverlapFor(chunkTokens: number): number {
  return Math.floor(chunkTokens * MAX_OVERLAP_SHARE);
}

function field(key: RagSettingKey) {
  const { min, max } = RAG_LIMITS[key];
  const label = LABELS[key];
  return z
    .number(`${label} must be a number`)
    .int(`${label} must be a whole number`)
    .min(min, `${label} must be at least ${min}`)
    .max(max, `${label} can be at most ${max}`);
}

/** PUT /api/settings/rag: all four values, each a whole number inside its limits. */
export const ragSettingsSchema = z
  .object({
    chunkTokens: field('chunkTokens'),
    chunkOverlapTokens: field('chunkOverlapTokens'),
    passagesPerAnswer: field('passagesPerAnswer'),
    searchDepth: field('searchDepth'),
  })
  .superRefine((values, ctx) => {
    const most = maxOverlapFor(values.chunkTokens);
    if (values.chunkOverlapTokens > most) {
      ctx.addIssue({
        code: 'custom',
        path: ['chunkOverlapTokens'],
        message: `Overlap can be at most half of the passage size (${most} for a passage size of ${values.chunkTokens})`,
      });
    }
  }) satisfies z.ZodType<UpdateRagSettingsRequest, unknown>;

function clamp(key: RagSettingKey, value: number): number {
  if (!Number.isFinite(value)) return RAG_DEFAULTS[key];
  const { min, max } = RAG_LIMITS[key];
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Any values brought inside the current limits and the overlap rule. */
export function normalizeRagValues(raw: RagSettingsValues): RagSettingsValues {
  const chunkTokens = clamp('chunkTokens', raw.chunkTokens);
  return {
    chunkTokens,
    chunkOverlapTokens: Math.min(clamp('chunkOverlapTokens', raw.chunkOverlapTokens), maxOverlapFor(chunkTokens)),
    passagesPerAnswer: clamp('passagesPerAnswer', raw.passagesPerAnswer),
    searchDepth: clamp('searchDepth', raw.searchDepth),
  };
}

function isDefault(values: RagSettingsValues): boolean {
  return KEYS.every((key) => values[key] === RAG_DEFAULTS[key]);
}

/**
 * What the chunker is given for these settings. The hard maximum keeps its ratio to the target
 * (380 → 600) and never exceeds the default maximum, so the defaults chunk exactly as before.
 */
export function chunkOptionsFor(
  values: Pick<RagSettingsValues, 'chunkTokens' | 'chunkOverlapTokens'>,
): Required<Pick<ChunkOptions, 'targetTokens' | 'maxTokens' | 'overlapTokens'>> {
  const ratio = CHUNK_DEFAULTS.maxTokens / CHUNK_DEFAULTS.targetTokens;
  return {
    targetTokens: values.chunkTokens,
    maxTokens: Math.min(CHUNK_DEFAULTS.maxTokens, Math.round(values.chunkTokens * ratio)),
    overlapTokens: values.chunkOverlapTokens,
  };
}

interface RagRow {
  chunk_tokens: number;
  chunk_overlap_tokens: number;
  passages_per_answer: number;
  search_depth: number;
}

async function loadRow(tx: TenantTx): Promise<RagRow | null> {
  const { rows } = await tx.query<RagRow>(
    `SELECT chunk_tokens, chunk_overlap_tokens, passages_per_answer, search_depth
       FROM user_rag_settings WHERE user_id = $1`,
    [tx.userId],
  );
  return rows[0] ?? null;
}

function fromRow(row: RagRow | null): RagSettingsValues {
  if (!row) return { ...RAG_DEFAULTS };
  return normalizeRagValues({
    chunkTokens: row.chunk_tokens,
    chunkOverlapTokens: row.chunk_overlap_tokens,
    passagesPerAnswer: row.passages_per_answer,
    searchDepth: row.search_depth,
  });
}

function toDTO(values: RagSettingsValues): RagSettingsDTO {
  return {
    values,
    defaults: { ...RAG_DEFAULTS },
    limits: {
      chunkTokens: { ...RAG_LIMITS.chunkTokens },
      chunkOverlapTokens: { ...RAG_LIMITS.chunkOverlapTokens },
      passagesPerAnswer: { ...RAG_LIMITS.passagesPerAnswer },
      searchDepth: { ...RAG_LIMITS.searchDepth },
    },
    maxOverlapShare: MAX_OVERLAP_SHARE,
    customized: !isDefault(values),
  };
}

/** The values in force for this user. Used by ingestion (passage size, overlap) and by answers. */
export async function loadRagValues(userId: string): Promise<RagSettingsValues> {
  return fromRow(await withTenant(userId, loadRow));
}

export async function getRagSettings(userId: string): Promise<RagSettingsDTO> {
  return toDTO(await loadRagValues(userId));
}

/** Saving the defaults removes the row, so "customized" always means "differs from the defaults". */
export async function saveRagSettings(userId: string, input: UpdateRagSettingsRequest): Promise<RagSettingsDTO> {
  const values = normalizeRagValues(input);
  await withTenant(userId, async (tx) => {
    if (isDefault(values)) {
      await tx.query('DELETE FROM user_rag_settings WHERE user_id = $1', [tx.userId]);
      return;
    }
    await tx.query(
      `INSERT INTO user_rag_settings (user_id, chunk_tokens, chunk_overlap_tokens, passages_per_answer, search_depth)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE
         SET chunk_tokens = EXCLUDED.chunk_tokens,
             chunk_overlap_tokens = EXCLUDED.chunk_overlap_tokens,
             passages_per_answer = EXCLUDED.passages_per_answer,
             search_depth = EXCLUDED.search_depth,
             updated_at = now()`,
      [tx.userId, values.chunkTokens, values.chunkOverlapTokens, values.passagesPerAnswer, values.searchDepth],
    );
  });
  return toDTO(values);
}

export async function resetRagSettings(userId: string): Promise<void> {
  await withTenant(userId, (tx) => tx.query('DELETE FROM user_rag_settings WHERE user_id = $1', [tx.userId]));
}
