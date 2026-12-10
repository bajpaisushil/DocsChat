import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Worker as TesseractWorker } from 'tesseract.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { isPageNumberText } from './layout/furniture.js';
import { joinWrappedLines } from './layout/text.js';
import type { ParagraphBlock } from './types.js';

/* ------------------------------------------------------------------------------------------------
 * OCR for scanned PDF pages: pdfjs renders the page onto an @napi-rs/canvas canvas (scale 2), the PNG
 * goes through tesseract.js (English, LSTM). The language data is cached under
 * MODEL_CACHE_DIR/tesseract and downloaded by us (with a timeout) so the tesseract worker itself
 * never touches the network. One engine per document; always terminate it.
 * ---------------------------------------------------------------------------------------------- */

export const OCR_LANG = 'eng';
/** Same source tesseract.js uses by default for LSTM-only English data. */
const LANG_DATA_URL = `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${OCR_LANG}/4.0.0_best_int/${OCR_LANG}.traineddata.gz`;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const INIT_TIMEOUT_MS = 60_000;
const PAGE_TIMEOUT_MS = 120_000;
/** Longest rendered side in pixels (keeps huge pages from allocating giant canvases). */
const MAX_RENDER_SIDE = 4000;

export function ocrCacheDir(): string {
  return path.join(config.MODEL_CACHE_DIR, 'tesseract');
}

function langDataPath(): string {
  return path.join(ocrCacheDir(), `${OCR_LANG}.traineddata`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Turns whatever a library rejected with (tesseract.js rejects with strings) into an Error. */
function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  return new Error(typeof err === 'string' ? err : 'Unknown OCR error');
}

/** Ensures the English language data is in the local cache (downloads it once when allowed). */
async function ensureLanguageData(): Promise<string> {
  const target = langDataPath();
  if (existsSync(target)) return target;
  if (!config.ALLOW_REMOTE_MODELS) {
    throw new Error('OCR language data is not installed and remote downloads are disabled');
  }
  await mkdir(path.dirname(target), { recursive: true });
  const res = await fetch(LANG_DATA_URL, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`OCR language data download failed (HTTP ${res.status})`);
  const gz = Buffer.from(await res.arrayBuffer());
  const data = gz[0] === 0x1f && gz[1] === 0x8b ? gunzipSync(gz) : gz;
  if (data.length < 1_000_000) throw new Error('OCR language data download looks truncated');
  const tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, target);
  return target;
}

export interface OcrEngine {
  /** Recognises one page image; returns plain text (paragraphs separated by blank lines). */
  recognize(png: Buffer): Promise<string>;
  terminate(): Promise<void>;
}

/** Starts a tesseract worker. Throws when OCR cannot initialise (offline, wasm error, timeout). */
export async function createOcrEngine(): Promise<OcrEngine> {
  await ensureLanguageData();
  const { default: Tesseract } = await import('tesseract.js');
  let worker: TesseractWorker;
  try {
    worker = await withTimeout(
      Tesseract.createWorker(OCR_LANG, Tesseract.OEM.LSTM_ONLY, {
        cachePath: ocrCacheDir(),
        // The data is already cached; never let the worker fetch anything.
        langPath: ocrCacheDir(),
        gzip: false,
        cacheMethod: 'readOnly',
        logger: () => undefined,
        errorHandler: () => undefined,
      }),
      INIT_TIMEOUT_MS,
      'OCR initialisation',
    );
  } catch (err) {
    throw toError(err);
  }
  let alive = true;
  return {
    async recognize(png: Buffer): Promise<string> {
      try {
        const result = await withTimeout(worker.recognize(png), PAGE_TIMEOUT_MS, 'OCR of one page');
        return result.data.text;
      } catch (err) {
        throw toError(err);
      }
    },
    async terminate(): Promise<void> {
      if (!alive) return;
      alive = false;
      try {
        await worker.terminate();
      } catch (err) {
        logger.warn({ err: toError(err).message }, 'ocr: worker terminate failed');
      }
    },
  };
}

/**
 * Downloads and verifies the OCR language data (used by the Docker build so OCR works offline).
 * Throws if the data cannot be fetched or tesseract cannot start.
 */
export async function prefetchOcrData(): Promise<void> {
  try {
    await ensureLanguageData();
    const engine = await createOcrEngine();
    await engine.terminate();
  } catch (err) {
    // A corrupt cached file would keep failing: remove it so the next attempt downloads again.
    await rm(langDataPath(), { force: true }).catch(() => undefined);
    throw toError(err);
  }
}

/** Renders a PDF page to PNG at `scale` (capped so the longest side stays ≤ 4000 px). */
export async function renderPageToPng(page: PDFPageProxy, scale = 2): Promise<Buffer> {
  const { createCanvas } = await import('@napi-rs/canvas');
  const base = page.getViewport({ scale: 1 });
  const longest = Math.max(base.width, base.height) || 1;
  const viewport = page.getViewport({ scale: Math.min(scale, MAX_RENDER_SIDE / longest) });
  const canvas = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
  // pdfjs only needs getContext('2d') and width/height, which the napi canvas provides.
  await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport, background: '#ffffff' }).promise;
  return canvas.encode('png');
}

/** OCR text -> paragraph blocks (blank-line separated), dropping page numbers and noise. */
export function ocrTextToBlocks(text: string, page: number): ParagraphBlock[] {
  const blocks: ParagraphBlock[] = [];
  for (const chunk of text.split(/\n\s*\n/)) {
    const lines = chunk
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const joined = joinWrappedLines(lines);
    if (joined.replace(/[^\p{L}\p{N}]/gu, '').length < 3) continue;
    if (isPageNumberText(joined)) continue;
    blocks.push({ type: 'paragraph', page, text: joined, ocr: true });
  }
  return blocks;
}
