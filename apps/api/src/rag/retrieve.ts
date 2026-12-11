import { withTenant, type TenantTx } from '../db/pool.js';
import { logger } from '../logger.js';
import { EMBEDDING_DIMENSIONS, toPgVector, type Embedder, type Reranker } from '../ml/types.js';
import { STOPWORDS, symmetricOverlap, truncateToTokens } from './text.js';
import type { RetrievalResult, RetrievedChunk, RetrieveParams } from './types.js';

/* ================================================================================================
 * Hybrid retrieval over the user's CURRENT document versions (spec §3)
 *
 *   embed query (outside any transaction)
 *   ─▶ one short tenant transaction: "any documents in scope?" + exact vector scan + full-text search
 *   ─▶ reciprocal rank fusion ─▶ cross-encoder rerank (outside the transaction)
 *   ─▶ drop near-duplicates, keep topK ─▶ relevance gate → confidence
 *
 * Degraded modes are reported in `mode`, never hidden: no embedder → keyword_only; no keyword
 * hits → vector_only; no reranker → order by RRF and gate on cosine similarity.
 * ============================================================================================== */

export interface RetrievalTuning {
  /** Vector candidates (exact cosine scan over the user's current chunks). */
  vectorLimit: number;
  /** Full-text candidates (ts_rank_cd over an OR query). */
  keywordLimit: number;
  /** Reciprocal-rank-fusion constant k in 1 / (k + rank). */
  rrfK: number;
  /** Fused candidates handed to the cross-encoder. */
  fusedLimit: number;
  /** Passages returned when RetrieveParams.topK is not given. */
  topK: number;
  /** Passage length given to the cross-encoder, in estimated tokens. */
  rerankPassageTokens: number;
  /** Near-duplicates: same version, chunk_index within this distance … */
  nearDuplicateIndexDistance: number;
  /** … and at least this share of (the smaller chunk's) content words in common. */
  nearDuplicateOverlap: number;
  /** Cap on the number of terms in the keyword query. */
  maxKeywordTerms: number;
  gate: {
    /** With a reranker: none if best logit < rerankNone AND best cosine < cosineNoneWithRerank. */
    rerankNone: number;
    cosineNoneWithRerank: number;
    /** With a reranker: low below this logit … */
    rerankLow: number;
    /** … medium below this one, else high. */
    rerankMedium: number;
    /** Without a reranker (cosine of the best vector hit): none / low / medium below these. */
    cosineNone: number;
    cosineLow: number;
    cosineMedium: number;
  };
}

/**
 * Every retrieval threshold and limit in one place. Read at call time, so the evaluation harness
 * may tune it in-process; production code never mutates it.
 */
export const RETRIEVAL_TUNING: RetrievalTuning = {
  vectorLimit: 40,
  keywordLimit: 40,
  rrfK: 60,
  fusedLimit: 24,
  topK: 6,
  rerankPassageTokens: 512,
  nearDuplicateIndexDistance: 1,
  nearDuplicateOverlap: 0.8,
  maxKeywordTerms: 24,
  gate: {
    rerankNone: -6,
    cosineNoneWithRerank: 0.5,
    rerankLow: -2,
    rerankMedium: 2,
    cosineNone: 0.45,
    cosineLow: 0.55,
    cosineMedium: 0.65,
  },
};

export interface RetrievalDeps {
  /** null = embeddings unavailable → keyword-only retrieval. */
  embedder: Embedder | null;
  /** null = no cross-encoder → RRF order, cosine gate. */
  reranker: Reranker | null;
}

/* ------------------------------------------------------------------------------------------------
 * Keyword query
 * ---------------------------------------------------------------------------------------------- */

// Decimals stay whole ("3.5" is one lexeme in Postgres); everything else splits into letter/digit runs.
const KEYWORD_TOKEN_RE = /\d+\.\d+|[\p{L}\p{N}]+/gu;
const NUMBER_RE = /^\d+(?:\.\d+)?$/;

/**
 * Content words of the question for full-text search: lower-cased letter/digit runs, stop words
 * and single letters removed, numbers and codes kept. A number written right after a hyphen
 * ("ISO-9001", "INV-2024-001") is also kept with the sign, because that is how Postgres' parser
 * indexes it ('-9001').
 */
export function keywordTerms(question: string): string[] {
  const text = question.normalize('NFKC').toLowerCase();
  const terms: string[] = [];
  const seen = new Set<string>();
  const add = (term: string): void => {
    if (terms.length < RETRIEVAL_TUNING.maxKeywordTerms && !seen.has(term)) {
      seen.add(term);
      terms.push(term);
    }
  };
  for (const m of text.matchAll(KEYWORD_TOKEN_RE)) {
    const token = m[0];
    if (token.length > 64) continue;
    if (!NUMBER_RE.test(token)) {
      if (token.length < 2 || STOPWORDS.has(token)) continue;
      add(token);
      continue;
    }
    add(token);
    if (text.charAt(m.index - 1) === '-') add(`-${token}`);
  }
  return terms;
}

/**
 * OR-query for `to_tsquery('english', …)`, e.g. `'notice' | 'period' | '30'`, or null when the
 * question has no content words. Terms contain only letters, digits, '.' and a leading '-', and
 * are quoted, so the result is always valid tsquery syntax.
 */
export function buildKeywordQuery(question: string): string | null {
  const terms = keywordTerms(question);
  return terms.length ? terms.map((t) => `'${t}'`).join(' | ') : null;
}

/* ------------------------------------------------------------------------------------------------
 * Fusion, de-duplication, gate (pure)
 * ---------------------------------------------------------------------------------------------- */

/**
 * Reciprocal rank fusion: score(id) = Σ 1 / (k + rank) over the rankings it appears in (rank
 * starts at 1). Sorted by score, then by best single rank, then by first appearance.
 */
export function reciprocalRankFusion(
  rankings: ReadonlyArray<ReadonlyArray<string>>,
  k: number = RETRIEVAL_TUNING.rrfK,
): Array<{ id: string; score: number }> {
  const fused = new Map<string, { score: number; bestRank: number; order: number }>();
  for (const ranking of rankings) {
    const seen = new Set<string>();
    let rank = 0;
    for (const id of ranking) {
      if (seen.has(id)) continue;
      seen.add(id);
      rank++;
      const entry = fused.get(id);
      if (entry) {
        entry.score += 1 / (k + rank);
        entry.bestRank = Math.min(entry.bestRank, rank);
      } else {
        fused.set(id, { score: 1 / (k + rank), bestRank: rank, order: fused.size });
      }
    }
  }
  return [...fused.entries()]
    .sort(([, a], [, b]) => b.score - a.score || a.bestRank - b.bestRank || a.order - b.order)
    .map(([id, { score }]) => ({ id, score }));
}

export interface DedupItem {
  versionId: string;
  chunkIndex: number;
  content: string;
}

/**
 * Walks `ordered` (best first) and keeps up to `limit` items, skipping any item that nearly
 * duplicates one already kept: same version, neighbouring chunk_index, ≥ 80% content-word overlap
 * (chunks carry a little overlap from their neighbours).
 */
export function selectDistinct<T extends DedupItem>(ordered: readonly T[], limit: number): T[] {
  const kept: T[] = [];
  for (const item of ordered) {
    if (kept.length >= limit) break;
    const duplicate = kept.some(
      (other) =>
        other.versionId === item.versionId &&
        Math.abs(other.chunkIndex - item.chunkIndex) <= RETRIEVAL_TUNING.nearDuplicateIndexDistance &&
        symmetricOverlap(other.content, item.content) >= RETRIEVAL_TUNING.nearDuplicateOverlap,
    );
    if (!duplicate) kept.push(item);
  }
  return kept;
}

/**
 * Relevance gate (§3.5). With a reranker: none if (best logit < −6 AND best cosine < 0.50),
 * low < −2, medium < 2, else high. Without: cosine none < 0.45, low < 0.55, medium < 0.65.
 * Keyword hits with neither signal (embedder and reranker both down) are 'low': the model still
 * decides, and may answer NOT_FOUND.
 */
export function assessConfidence(input: {
  candidateCount: number;
  bestRerank: number | null;
  bestCosine: number | null;
}): RetrievalResult['confidence'] {
  const gate = RETRIEVAL_TUNING.gate;
  if (input.candidateCount === 0) return 'none';
  const { bestRerank, bestCosine } = input;
  if (bestRerank !== null) {
    if (bestRerank < gate.rerankNone && (bestCosine ?? -Infinity) < gate.cosineNoneWithRerank) return 'none';
    if (bestRerank < gate.rerankLow) return 'low';
    if (bestRerank < gate.rerankMedium) return 'medium';
    return 'high';
  }
  if (bestCosine !== null) {
    if (bestCosine < gate.cosineNone) return 'none';
    if (bestCosine < gate.cosineLow) return 'low';
    if (bestCosine < gate.cosineMedium) return 'medium';
    return 'high';
  }
  return 'low';
}

/* ------------------------------------------------------------------------------------------------
 * SQL (always inside withTenant: row-level security limits every row to the user)
 * ---------------------------------------------------------------------------------------------- */

interface ChunkRow {
  id: string;
  document_id: string;
  version_id: string;
  chunk_index: number;
  kind: string;
  section_path: string | null;
  page_start: number | null;
  page_end: number | null;
  content: string;
  flags: unknown;
  document_title: string;
  version_number: number;
}
interface VectorRow extends ChunkRow {
  cosine: number;
}
interface KeywordRow extends ChunkRow {
  rank: number;
}

const CHUNK_COLUMNS = `c.id, c.document_id, c.version_id, c.chunk_index, c.kind, c.section_path,
  c.page_start, c.page_end, c.content, c.flags, d.title AS document_title, v.version_number`;

// Only the current version of each document is searchable.
const CURRENT_VERSION_JOIN = `JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.version_id
JOIN document_versions v ON v.id = c.version_id`;

const HAS_DOCUMENTS_SQL = `SELECT EXISTS (
  SELECT 1 FROM documents d
  WHERE d.user_id = $1
    AND d.current_version_id IS NOT NULL
    AND ($2::uuid[] IS NULL OR d.id = ANY($2::uuid[]))
) AS has_documents`;

// Exact scan (no ANN index by design): cosine distance over the user's current chunks.
// Vectors from a different embedding model are never compared.
const VECTOR_SQL = `SELECT ${CHUNK_COLUMNS}, 1 - (c.embedding <=> $3::vector) AS cosine
FROM chunks c
${CURRENT_VERSION_JOIN}
WHERE c.user_id = $1
  AND ($2::uuid[] IS NULL OR c.document_id = ANY($2::uuid[]))
  AND c.embedding IS NOT NULL
  AND (v.embedding_model IS NULL OR v.embedding_model = $4)
ORDER BY c.embedding <=> $3::vector, c.id
LIMIT $5`;

const KEYWORD_SQL = `SELECT ${CHUNK_COLUMNS}, ts_rank_cd(c.tsv, q.query) AS rank
FROM to_tsquery('english'::regconfig, $3::text) AS q(query)
JOIN chunks c ON c.tsv @@ q.query
${CURRENT_VERSION_JOIN}
WHERE c.user_id = $1
  AND ($2::uuid[] IS NULL OR c.document_id = ANY($2::uuid[]))
ORDER BY rank DESC, c.id
LIMIT $4`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** null = all documents; malformed ids can't match anything, so they are dropped. */
function normaliseScope(documentIds: string[] | null): string[] | null {
  if (documentIds === null) return null;
  return [...new Set(documentIds.filter((id) => UUID_RE.test(id)))];
}

interface FetchArgs {
  documentIds: string[] | null;
  queryVector: Float32Array | null;
  embedderId: string | null;
  keywordQuery: string | null;
}

interface FetchedCandidates {
  noDocuments: boolean;
  vectorRows: VectorRow[];
  keywordRows: KeywordRow[];
}

/** Three short statements in the caller's tenant transaction. No network I/O happens here. */
async function fetchCandidates(tx: TenantTx, args: FetchArgs): Promise<FetchedCandidates> {
  const scope = normaliseScope(args.documentIds);
  const has = await tx.query<{ has_documents: boolean }>(HAS_DOCUMENTS_SQL, [tx.userId, scope]);
  if (!has.rows[0]?.has_documents) return { noDocuments: true, vectorRows: [], keywordRows: [] };
  const vectorRows = args.queryVector
    ? (
        await tx.query<VectorRow>(VECTOR_SQL, [
          tx.userId,
          scope,
          toPgVector(args.queryVector),
          args.embedderId,
          RETRIEVAL_TUNING.vectorLimit,
        ])
      ).rows
    : [];
  const keywordRows = args.keywordQuery
    ? (await tx.query<KeywordRow>(KEYWORD_SQL, [tx.userId, scope, args.keywordQuery, RETRIEVAL_TUNING.keywordLimit]))
        .rows
    : [];
  return { noDocuments: false, vectorRows, keywordRows };
}

/* ------------------------------------------------------------------------------------------------
 * Local models (failures degrade, never throw — except when the caller aborted)
 * ---------------------------------------------------------------------------------------------- */

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

async function embedQuerySafely(embedder: Embedder | null, query: string): Promise<Float32Array | null> {
  if (!embedder || !query.trim()) return null;
  try {
    const vector = await embedder.embedQuery(query);
    if (vector.length !== EMBEDDING_DIMENSIONS || !vector.every((x) => Number.isFinite(x))) {
      logger.warn({ embedder: embedder.id, dims: vector.length }, 'rag: unusable query embedding; keyword-only retrieval');
      return null;
    }
    return vector;
  } catch (err) {
    logger.warn({ embedder: embedder.id, err: errorName(err) }, 'rag: query embedding failed; keyword-only retrieval');
    return null;
  }
}

async function rerankSafely(
  reranker: Reranker | null,
  query: string,
  passages: string[],
  signal: AbortSignal | undefined,
): Promise<number[] | null> {
  if (!reranker || passages.length === 0) return null;
  try {
    const scores = await reranker.score(query, passages, signal ? { signal } : undefined);
    if (scores.length !== passages.length || scores.some((s) => !Number.isFinite(s))) {
      logger.warn({ reranker: reranker.id }, 'rag: reranker returned unusable scores; using fusion order');
      return null;
    }
    return scores;
  } catch (err) {
    if (signal?.aborted) throw err;
    logger.warn({ reranker: reranker.id, err: errorName(err) }, 'rag: reranking failed; using fusion order');
    return null;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Ranking
 * ---------------------------------------------------------------------------------------------- */

interface Candidate extends DedupItem {
  chunk: RetrievedChunk;
}

function parseFlags(raw: unknown): RetrievedChunk['flags'] {
  const flags: RetrievedChunk['flags'] = {};
  if (raw !== null && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    if (record.suspicious === true) flags.suspicious = true;
    if (record.ocr === true) flags.ocr = true;
  }
  return flags;
}

function toCandidate(row: ChunkRow): Candidate {
  const chunk: RetrievedChunk = {
    chunkId: row.id,
    documentId: row.document_id,
    versionId: row.version_id,
    documentTitle: row.document_title,
    versionNumber: row.version_number,
    kind: row.kind === 'table' ? 'table' : 'text',
    sectionPath: row.section_path ?? '',
    pageStart: row.page_start,
    pageEnd: row.page_end,
    content: row.content,
    flags: parseFlags(row.flags),
    scores: { vector: null, keyword: null, rrf: 0, rerank: null },
  };
  return { chunk, versionId: row.version_id, chunkIndex: row.chunk_index, content: row.content };
}

/** What the cross-encoder reads: section trail + passage, cut to ~512 tokens. */
function rerankText(chunk: RetrievedChunk): string {
  const text = chunk.sectionPath ? `${chunk.sectionPath}\n${chunk.content}` : chunk.content;
  return truncateToTokens(text, RETRIEVAL_TUNING.rerankPassageTokens);
}

async function rankCandidates(
  fetched: FetchedCandidates,
  params: RetrieveParams,
  reranker: Reranker | null,
  usedVectors: boolean,
): Promise<RetrievalResult> {
  const { vectorRows, keywordRows } = fetched;
  const mode: RetrievalResult['mode'] = !usedVectors
    ? 'keyword_only'
    : keywordRows.length === 0
      ? 'vector_only'
      : vectorRows.length === 0
        ? 'keyword_only'
        : 'hybrid';
  if (fetched.noDocuments) {
    return { chunks: [], candidateCount: 0, mode, confidence: 'none', noDocuments: true };
  }

  const byId = new Map<string, Candidate>();
  for (const row of vectorRows) {
    const candidate = toCandidate(row);
    candidate.chunk.scores.vector = row.cosine;
    byId.set(row.id, candidate);
  }
  for (const row of keywordRows) {
    const candidate = byId.get(row.id) ?? toCandidate(row);
    candidate.chunk.scores.keyword = row.rank;
    byId.set(row.id, candidate);
  }

  const topK = Math.max(1, Math.floor(params.topK ?? RETRIEVAL_TUNING.topK));
  // Never rerank fewer candidates than the passages asked for.
  const fusedLimit = Math.max(topK, Math.floor(params.fusedLimit ?? RETRIEVAL_TUNING.fusedLimit));
  const fused = reciprocalRankFusion([vectorRows.map((r) => r.id), keywordRows.map((r) => r.id)]).slice(
    0,
    fusedLimit,
  );
  const candidates: Candidate[] = [];
  for (const { id, score } of fused) {
    const candidate = byId.get(id);
    if (!candidate) continue;
    candidate.chunk.scores.rrf = score;
    candidates.push(candidate);
  }

  const logits = await rerankSafely(reranker, params.query, candidates.map((c) => rerankText(c.chunk)), params.signal);
  let ordered = candidates;
  if (logits) {
    candidates.forEach((c, i) => {
      c.chunk.scores.rerank = logits[i] ?? null;
    });
    // Array#sort is stable: equal logits keep fusion order.
    ordered = [...candidates].sort(
      (a, b) =>
        (b.chunk.scores.rerank ?? -Infinity) - (a.chunk.scores.rerank ?? -Infinity) ||
        b.chunk.scores.rrf - a.chunk.scores.rrf,
    );
  }

  const selected = selectDistinct(ordered, topK);
  const confidence = assessConfidence({
    candidateCount: candidates.length,
    bestRerank: logits && logits.length ? Math.max(...logits) : null,
    bestCosine: vectorRows.length ? Math.max(...vectorRows.map((r) => r.cosine)) : null,
  });
  return {
    chunks: selected.map((c) => c.chunk),
    candidateCount: candidates.length,
    mode,
    confidence,
    noDocuments: false,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Entry points
 * ---------------------------------------------------------------------------------------------- */

/**
 * Retrieval inside a tenant transaction the caller already holds. Note that the query embedding
 * and reranking then run while that transaction is open — prefer retrieveWithTenant.
 */
export async function retrieve(tx: TenantTx, params: RetrieveParams, deps: RetrievalDeps): Promise<RetrievalResult> {
  params.signal?.throwIfAborted();
  const queryVector = await embedQuerySafely(deps.embedder, params.query);
  params.signal?.throwIfAborted();
  const fetched = await fetchCandidates(tx, {
    documentIds: params.documentIds,
    queryVector,
    embedderId: deps.embedder?.id ?? null,
    keywordQuery: buildKeywordQuery(params.query),
  });
  params.signal?.throwIfAborted();
  return rankCandidates(fetched, params, deps.reranker, queryVector !== null);
}

/**
 * Retrieval for `userId` with the shortest possible transaction: embeds the query first, runs
 * only the SQL inside withTenant, then reranks after the transaction has committed.
 * Throws the signal's reason when aborted.
 */
export async function retrieveWithTenant(
  userId: string,
  params: RetrieveParams,
  deps: RetrievalDeps,
): Promise<RetrievalResult> {
  params.signal?.throwIfAborted();
  const queryVector = await embedQuerySafely(deps.embedder, params.query);
  params.signal?.throwIfAborted();
  const args: FetchArgs = {
    documentIds: params.documentIds,
    queryVector,
    embedderId: deps.embedder?.id ?? null,
    keywordQuery: buildKeywordQuery(params.query),
  };
  const fetched = await withTenant(userId, (tx) => fetchCandidates(tx, args));
  params.signal?.throwIfAborted();
  return rankCandidates(fetched, params, deps.reranker, queryVector !== null);
}
