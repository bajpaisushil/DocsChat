import { createHash } from 'node:crypto';
import type {
  CloudProviderId,
  DocumentOverview,
  FileKind,
  LocalLlmDTO,
  PullEvent,
  ProviderStatusDTO,
} from '@docschat/shared';
import { withTenant } from '../../../src/db/pool.js';
import type { AppDeps, IngestFns, LocalLlmAdmin } from '../../../src/deps-types.js';
import {
  ParseError,
  type ChunkDraft,
  type ParsedBlock,
  type ParsedDocument,
} from '../../../src/ingest/types.js';
import type { ChainOptions, ChainStreamEvent, LlmChain, LlmRequest, ProviderCredential } from '../../../src/llm/types.js';
import { EMBEDDING_DIMENSIONS, type Embedder } from '../../../src/ml/types.js';
import type { AnswerEvent, AnswerFn, AnswerInput, SourcePassage } from '../../../src/rag/types.js';

/* ------------------------------------------------------------------------------------------------
 * Deterministic fakes: no models, no network, no keys.
 * ---------------------------------------------------------------------------------------------- */

/** Bag-of-words hashed into 384 dims, L2-normalised. Same text → same vector. */
export function hashVector(text: string): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMENSIONS);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    const h = createHash('sha256').update(word).digest();
    const idx = h.readUInt16BE(0) % EMBEDDING_DIMENSIONS;
    v[idx] = (v[idx] ?? 0) + (h[2] ?? 0) / 255 + 0.5;
  }
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return v.map((x) => x / norm);
}

export interface FakeEmbedder extends Embedder {
  batches: number[];
  /** Called before each batch is embedded (lets tests observe the version mid-pipeline). */
  onBatch?: () => Promise<void>;
}

export function fakeEmbedder(): FakeEmbedder {
  const embedder: FakeEmbedder = {
    id: 'fake/hash-embedder',
    dimensions: EMBEDDING_DIMENSIONS,
    batches: [],
    async embedDocuments(texts) {
      embedder.batches.push(texts.length);
      if (embedder.onBatch) await embedder.onBatch();
      return texts.map(hashVector);
    },
    embedQuery: (text) => Promise.resolve(hashVector(text)),
    warmup: () => Promise.resolve(),
    isReady: () => true,
  };
  return embedder;
}

export interface FakeChain extends LlmChain {
  tested: Array<{ provider: CloudProviderId; credential: ProviderCredential | null }>;
  statusCalls: Array<Omit<ChainOptions, 'signal'>>;
}

/** testCredential accepts keys starting with "sk-good". */
export function fakeChain(): FakeChain {
  const chain: FakeChain = {
    tested: [],
    statusCalls: [],
    async *stream(_req: LlmRequest, _opts: ChainOptions): AsyncGenerator<ChainStreamEvent> {
      await Promise.resolve();
      yield { type: 'provider', providerId: 'anthropic', label: 'Fake Claude', model: 'fake-model' };
      yield { type: 'text', text: 'OK' };
      yield {
        type: 'done',
        providerId: 'anthropic',
        label: 'Fake Claude',
        model: 'fake-model',
        text: 'OK',
        stopReason: 'end_turn',
        fallbackReason: null,
      };
    },
    generate: () =>
      Promise.resolve({
        providerId: 'anthropic',
        label: 'Fake Claude',
        model: 'fake-model',
        text: 'OK',
        stopReason: 'end_turn',
        fallbackReason: null,
      }),
    status: (opts) => {
      chain.statusCalls.push(opts);
      const providers: ProviderStatusDTO[] = (['anthropic', 'openai', 'xai'] as const).map((id, i) => ({
        id,
        label: id,
        model: opts.userCredentials?.[id]?.model ?? `${id}-default`,
        state: opts.privacyMode === 'local_only' ? 'disabled_by_privacy' : 'ready',
        detail: null,
        role: i === 0 ? 'primary' : 'backup',
        keySource: opts.userCredentials?.[id] ? 'user' : 'server',
      }));
      return Promise.resolve(providers);
    },
    testCredential: (provider, credential) => {
      chain.tested.push({ provider, credential });
      const model = credential?.model ?? `${provider}-default`;
      if (credential === null) return Promise.resolve({ ok: true, message: 'Server key works.', model });
      return Promise.resolve(
        credential.apiKey.startsWith('sk-good')
          ? { ok: true, message: `Key works — ${model} replied.`, model }
          : { ok: false, message: 'Invalid API key.', model },
      );
    },
  };
  return chain;
}

/* ------------------------------------------------------------------------------------------------
 * Ingestion fakes
 * ---------------------------------------------------------------------------------------------- */

const TEXT_KINDS: Record<string, FileKind> = { txt: 'txt', md: 'md', csv: 'csv' };

export function fakeDetectFileKind(buf: Buffer, filename: string): FileKind | null {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return ext === 'xlsx' ? 'xlsx' : 'docx';
  const kind = TEXT_KINDS[ext];
  if (!kind) return null;
  if (buf.includes(0)) return null;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return kind;
  } catch {
    return null;
  }
}

/** "# Heading" lines → headings, blank-line separated paragraphs; magic words trigger failures. */
export async function fakeParseDocument(
  buf: Buffer,
  _kind: FileKind,
  opts: { onProgress?: (f: number, s: 'parsing' | 'ocr') => void },
): Promise<ParsedDocument> {
  await Promise.resolve();
  const text = buf.toString('utf8');
  if (text.includes('PERMANENT-FAIL')) throw new ParseError("This file looks damaged and couldn't be read.");
  if (text.includes('TRANSIENT-FAIL')) throw new Error('temporary parser failure');
  opts.onProgress?.(0.5, 'parsing');
  const blocks: ParsedBlock[] = [];
  for (const para of text.split(/\n\s*\n/)) {
    const t = para.trim();
    if (!t) continue;
    const heading = /^#\s+(.+)$/.exec(t);
    if (heading?.[1]) blocks.push({ type: 'heading', level: 1, text: heading[1], page: 1 });
    else blocks.push({ type: 'paragraph', text: t, page: 1 });
  }
  opts.onProgress?.(1, 'parsing');
  const firstHeading = blocks.find((b) => b.type === 'heading');
  return {
    title: firstHeading && 'text' in firstHeading ? firstHeading.text : null,
    pageCount: 1,
    blocks,
    warnings: [],
    stats: { tables: 0, ocrPages: [], unreadablePages: [], chars: text.length },
  };
}

export function fakeChunkDocument(doc: ParsedDocument, opts: { docTitle: string }): ChunkDraft[] {
  const out: ChunkDraft[] = [];
  let section = '';
  for (const block of doc.blocks) {
    if (block.type === 'heading') {
      section = block.text;
      continue;
    }
    if (block.type !== 'paragraph') continue;
    out.push({
      index: out.length,
      kind: 'text',
      sectionPath: section,
      pageStart: block.page,
      pageEnd: block.page,
      content: block.text,
      embedText: `Document: ${opts.docTitle}\nSection: ${section}\n\n${block.text}`,
      tokenCount: Math.ceil(block.text.length / 4),
      flags: {},
    });
  }
  return out;
}

export function fakeExtractiveOverview(title: string, chunks: ChunkDraft[]): DocumentOverview {
  return {
    summary: chunks[0]?.content.slice(0, 300) ?? '',
    docType: 'Other',
    keyPoints: [],
    suggestedQuestions: [`What does ${title} say?`],
    generatedBy: 'extractive',
  };
}

export function fakeIngest(overrides: Partial<IngestFns> = {}): IngestFns {
  return {
    detectFileKind: fakeDetectFileKind,
    parseDocument: fakeParseDocument,
    chunkDocument: fakeChunkDocument,
    detectPromptInjection: (text) => {
      const m = /ignore (all )?previous instructions/i.exec(text);
      return m ? [{ pattern: 'ignore-previous-instructions', excerpt: m[0] }] : [];
    },
    buildOverview: (input) =>
      Promise.resolve({
        summary: `Overview of ${input.title}`,
        docType: 'Report',
        keyPoints: ['Point one'],
        suggestedQuestions: ['What is this about?'],
        generatedBy: 'Fake Claude',
      }),
    extractiveOverview: fakeExtractiveOverview,
    ...overrides,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Answering fake: real retrieval-free lookup of the user's current chunks, scripted output.
 * ---------------------------------------------------------------------------------------------- */

export type AnswerScript = 'answer' | 'hang-after-delta' | 'throw' | 'passages';

async function currentPassages(input: AnswerInput): Promise<SourcePassage[]> {
  return withTenant(input.userId, async (tx) => {
    const { rows } = await tx.query<{
      id: string;
      document_id: string;
      version_id: string;
      title: string;
      version_number: number;
      section_path: string;
      page_start: number | null;
      page_end: number | null;
      content: string;
      kind: 'text' | 'table';
    }>(
      `SELECT c.id, c.document_id, c.version_id, d.title, v.version_number, c.section_path, c.page_start,
              c.page_end, c.content, c.kind
         FROM chunks c
         JOIN documents d ON d.current_version_id = c.version_id
         JOIN document_versions v ON v.id = c.version_id
        WHERE ($1::uuid[] IS NULL OR c.document_id = ANY($1::uuid[]))
        ORDER BY c.chunk_index LIMIT 2`,
      [input.documentIds],
    );
    return rows.map((r, i) => ({
      chunkId: r.id,
      documentId: r.document_id,
      versionId: r.version_id,
      documentTitle: r.title,
      versionNumber: r.version_number,
      kind: r.kind,
      sectionPath: r.section_path,
      pageStart: r.page_start,
      pageEnd: r.page_end,
      content: r.content,
      flags: {},
      scores: { vector: 0.8, keyword: null, rrf: 0.03, rerank: 2 },
      marker: i + 1,
    }));
  });
}

export interface FakeAnswerer {
  answer: AnswerFn;
  inputs: AnswerInput[];
  script: AnswerScript;
}

export function fakeAnswerer(script: AnswerScript = 'answer'): FakeAnswerer {
  const state: FakeAnswerer = {
    inputs: [],
    script,
    answer: async function* (input: AnswerInput): AsyncGenerator<AnswerEvent> {
      state.inputs.push(input);
      yield { type: 'status', stage: 'searching' };
      const sources = await currentPassages(input);
      if (state.script === 'throw') throw new Error('answerer exploded');
      yield { type: 'sources', sources };
      yield { type: 'status', stage: 'reading', detail: `Reading ${sources.length} passages` };
      yield { type: 'status', stage: 'generating' };
      if (state.script === 'passages') {
        // What the real pipeline stores when no model is reachable: quoted passages, every one cited.
        const content = sources.map((s) => `> ${s.content.trim().split('\n').join(' ')} [${s.marker}]`).join('\n\n');
        yield { type: 'provider', provider: 'extractive', model: 'extractive' };
        yield { type: 'delta', text: content };
        yield {
          type: 'result',
          result: {
            content,
            answerStatus: 'passages_only',
            provider: 'extractive',
            model: 'extractive',
            fallbackReason: 'No AI model was reachable.',
            citations: sources,
            verification: { status: 'passages_only', checkedSentences: 0, flagged: [], notes: [] },
          },
        };
        return;
      }
      yield { type: 'provider', provider: 'anthropic', model: 'Fake Claude' };
      yield { type: 'delta', text: 'The answer is 42 [1].' };
      if (state.script === 'hang-after-delta') {
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) resolve();
          input.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('aborted');
      }
      yield { type: 'delta', text: ' That is all.' };
      yield { type: 'status', stage: 'verifying' };
      const cited = sources.slice(0, 1);
      yield {
        type: 'result',
        result: {
          content: cited.length ? 'The answer is 42 [1]. That is all.' : 'NOT_FOUND',
          answerStatus: cited.length ? 'verified' : 'not_found',
          provider: 'anthropic',
          model: 'Fake Claude',
          fallbackReason: null,
          citations: cited,
          verification: {
            status: cited.length ? 'verified' : 'not_found',
            checkedSentences: 1,
            flagged: [],
            notes: [],
          },
        },
      };
    },
  };
  return state;
}

/* ------------------------------------------------------------------------------------------------
 * Local model admin fake
 * ---------------------------------------------------------------------------------------------- */

export function fakeLocalLlm(): LocalLlmAdmin & { active: string; installed: string[] } {
  const admin = {
    active: 'qwen2.5:3b',
    installed: ['qwen2.5:3b'],
    options: [
      { name: 'qwen2.5:3b', label: 'Qwen 2.5 3B', sizeLabel: '1.9 GB', description: 'Fast', recommended: true },
      { name: 'llama3.2:3b', label: 'Llama 3.2 3B', sizeLabel: '2.0 GB', description: 'Alt', recommended: false },
    ],
    status(): Promise<LocalLlmDTO> {
      return Promise.resolve({
        enabled: true,
        reachable: true,
        activeModel: admin.active,
        installedModels: [...admin.installed],
        options: admin.options,
        allowInstall: true,
      });
    },
    pull(model: string, onEvent: (e: PullEvent) => void): Promise<void> {
      onEvent({ type: 'progress', status: 'pulling manifest', completed: null, total: null });
      onEvent({ type: 'progress', status: 'downloading', completed: 50, total: 100 });
      admin.installed.push(model);
      onEvent({ type: 'done', model });
      return Promise.resolve();
    },
    setActive(model: string): Promise<LocalLlmDTO> {
      admin.active = model;
      return admin.status();
    },
  };
  return admin;
}

export function fakeDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  return {
    chain: fakeChain(),
    embedder: fakeEmbedder(),
    reranker: null,
    answerQuestion: fakeAnswerer().answer,
    ingest: fakeIngest(),
    localLlm: fakeLocalLlm(),
    suggestedModels: {
      anthropic: ['claude-opus-5-5', 'claude-sonnet-5-5'],
      openai: ['gpt-6.2-sol'],
      xai: ['grok-4.7'],
      groq: ['openai/gpt-oss-120b'],
    },
    kickJobs: () => undefined,
    ...overrides,
  };
}
