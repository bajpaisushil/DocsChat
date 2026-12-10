import { createRequire } from 'node:module';
import path from 'node:path';
import type * as PdfjsModule from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { logger } from '../../logger.js';
import { assemblePages } from '../layout/assemble.js';
import { removePageFurniture } from '../layout/furniture.js';
import { buildLines, itemsToRuns, type RawTextItem } from '../layout/lines.js';
import type { PageLines } from '../layout/types.js';
import { createOcrEngine, ocrTextToBlocks, renderPageToPng, type OcrEngine } from '../ocr.js';
import { ParseError, type ParseOptions, type ParsedBlock, type ParsedDocument } from '../types.js';
import {
  MESSAGES,
  blockText,
  goodMetadataTitle,
  isAbortError,
  isResourceError,
  makeDocument,
  titleFromBlocks,
} from './common.js';

/* ------------------------------------------------------------------------------------------------
 * PDF parser: pdfjs-dist (legacy build, Node "fake worker" on the main thread) -> positioned text
 * runs per page -> lines -> layout analysis (src/ingest/layout) -> blocks.
 * Pages are processed one at a time and released (page.cleanup()); only compact line data is kept.
 * Pages without a text layer are OCR'd (ocr.ts) up to opts.ocr.maxPages.
 * ---------------------------------------------------------------------------------------------- */

type Pdfjs = typeof PdfjsModule;

/** Pages with fewer non-space characters than this are treated as scanned. */
export const SCANNED_PAGE_CHARS = 20;

const require = createRequire(import.meta.url);
const PDFJS_ROOT = path.dirname(require.resolve('pdfjs-dist/package.json'));
const assetDir = (name: string) => path.join(PDFJS_ROOT, name) + path.sep;

let pdfjsPromise: Promise<Pdfjs> | null = null;

/** Loads pdfjs once. The worker module is imported up front so the fake worker never resolves paths at runtime. */
async function loadPdfjs(): Promise<Pdfjs> {
  pdfjsPromise ??= (async () => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const workerModule = 'pdfjs-dist/legacy/build/pdf.worker.mjs';
    await import(workerModule); // sets globalThis.pdfjsWorker
    return pdfjs;
  })();
  try {
    return await pdfjsPromise;
  } catch (err) {
    pdfjsPromise = null;
    throw err;
  }
}

const nonSpace = (s: string) => s.replace(/\s+/g, '').length;

/** Maps pdfjs failures to user-facing ParseErrors. */
function toParseError(err: unknown): ParseError {
  if (err instanceof ParseError) return err;
  const name = err instanceof Error ? err.name : '';
  if (name === 'PasswordException') return new ParseError(MESSAGES.password, true, { cause: err });
  if (name === 'InvalidPDFException' || name === 'FormatError' || name === 'UnknownErrorException') {
    return new ParseError(MESSAGES.damaged, true, { cause: err });
  }
  if (isResourceError(err)) return new ParseError(MESSAGES.transient, false, { cause: err });
  return new ParseError(MESSAGES.transient, false, { cause: err });
}

interface OcrState {
  engine: OcrEngine | null;
  unavailable: boolean;
  attempted: number;
}

function openDocument(pdfjs: Pdfjs, buf: Buffer) {
  return pdfjs.getDocument({
    // A copy: pdfjs may take ownership of (detach) the buffer it is given.
    data: new Uint8Array(buf),
    cMapUrl: assetDir('cmaps'),
    cMapPacked: true,
    standardFontDataUrl: assetDir('standard_fonts'),
    wasmUrl: assetDir('wasm'),
    iccUrl: assetDir('iccs'),
    // No font loading into the (non-existent) DOM, no system fonts, no eval (pdfjs 6 has none).
    disableFontFace: true,
    useSystemFonts: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    enableXfa: false,
    stopAtErrors: false,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
}

export async function parsePdf(buf: Buffer, opts: ParseOptions): Promise<ParsedDocument> {
  const { signal } = opts;
  signal?.throwIfAborted();
  const pdfjs = await loadPdfjs();
  const task = openDocument(pdfjs, buf);
  const ocr: OcrState = { engine: null, unavailable: false, attempted: 0 };
  try {
    let doc: PDFDocumentProxy;
    try {
      doc = await task.promise;
    } catch (err) {
      throw toParseError(err);
    }
    signal?.throwIfAborted();
    const numPages = doc.numPages;
    opts.onProgress?.(0, 'parsing');

    const pages: PageLines[] = [];
    const rawChars = new Map<number, number>();
    const ocrBlocks = new Map<number, ParsedBlock[]>();
    const ocrPages: number[] = [];
    const unreadable = new Set<number>();

    const runOcr = async (page: PDFPageProxy, pageNumber: number): Promise<boolean> => {
      if (!opts.ocr.enabled || ocr.unavailable || ocr.attempted >= opts.ocr.maxPages) return false;
      if (!ocr.engine) {
        try {
          ocr.engine = await createOcrEngine();
        } catch (err) {
          ocr.unavailable = true;
          logger.warn({ err: err instanceof Error ? err.message : 'unknown' }, 'ocr: engine unavailable');
          return false;
        }
      }
      ocr.attempted++;
      try {
        const png = await renderPageToPng(page, 2);
        signal?.throwIfAborted();
        const text = await ocr.engine.recognize(png);
        const blocks = ocrTextToBlocks(text, pageNumber);
        if (!blocks.length) return false;
        ocrBlocks.set(pageNumber, [...(ocrBlocks.get(pageNumber) ?? []), ...blocks]);
        ocrPages.push(pageNumber);
        return true;
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        logger.warn({ page: pageNumber, err: err instanceof Error ? err.message : 'unknown' }, 'ocr: page failed');
        // A timed-out or crashed worker is not reused.
        await ocr.engine.terminate();
        ocr.engine = null;
        ocr.unavailable = true;
        return false;
      }
    };

    // Pass 1: text layer of every page; OCR pages that have (almost) none.
    for (let p = 1; p <= numPages; p++) {
      signal?.throwIfAborted();
      let page: PDFPageProxy | null = null;
      let stage: 'parsing' | 'ocr' = 'parsing';
      try {
        page = await doc.getPage(p);
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        const items: RawTextItem[] = [];
        for (const item of content.items) if ('str' in item) items.push(item);
        const { runs, width, height } = itemsToRuns(items, viewport);
        const chars = runs.reduce((n, r) => n + nonSpace(r.text), 0);
        rawChars.set(p, chars);
        pages.push({ page: p, width, height, lines: buildLines(runs) });
        if (chars < SCANNED_PAGE_CHARS) {
          stage = 'ocr';
          if (!(await runOcr(page, p))) unreadable.add(p);
        }
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        if (err instanceof Error && err.name === 'PasswordException') throw toParseError(err);
        logger.warn({ page: p, err: err instanceof Error ? err.name : 'unknown' }, 'pdf: page could not be read');
        unreadable.add(p);
        if (!pages.some((pg) => pg.page === p)) pages.push({ page: p, width: 612, height: 792, lines: [] });
      } finally {
        page?.cleanup();
      }
      opts.onProgress?.(Math.min(0.97, p / numPages), stage);
    }

    // Pass 2: pages whose only text was a running header/footer or page number (scans with a stamp).
    const furnitureFree = removePageFurniture(pages).pages;
    for (const pg of furnitureFree) {
      const raw = rawChars.get(pg.page) ?? 0;
      if (raw < SCANNED_PAGE_CHARS) continue; // handled in pass 1
      const left = pg.lines.reduce((n, l) => n + nonSpace(l.text), 0);
      if (left >= SCANNED_PAGE_CHARS) continue;
      signal?.throwIfAborted();
      let page: PDFPageProxy | null = null;
      try {
        page = await doc.getPage(pg.page);
        if (!(await runOcr(page, pg.page)) && left === 0) unreadable.add(pg.page);
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        if (left === 0) unreadable.add(pg.page);
      } finally {
        page?.cleanup();
      }
    }

    const { blocks: laidOut } = assemblePages(pages);
    const blocks = mergeByPage(laidOut, ocrBlocks);
    for (const p of ocrPages) unreadable.delete(p);
    if (!blocks.some((b) => blockText(b).trim().length > 0)) throw new ParseError(MESSAGES.noText, true);

    let title: string | null = null;
    try {
      const meta = await doc.getMetadata();
      title = goodMetadataTitle((meta.info as Record<string, unknown>)['Title']);
    } catch {
      title = null;
    }
    opts.onProgress?.(1, 'parsing');
    return makeDocument(blocks, {
      title: title ?? titleFromBlocks(blocks),
      pageCount: numPages,
      ocrPages: [...new Set(ocrPages)].sort((a, b) => a - b),
      unreadablePages: [...unreadable].sort((a, b) => a - b),
    });
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    throw toParseError(err);
  } finally {
    await ocr.engine?.terminate();
    await task.destroy().catch(() => undefined);
  }
}

/** Inserts OCR blocks after the blocks of the same page (blocks are in page order). */
function mergeByPage(blocks: ParsedBlock[], extra: Map<number, ParsedBlock[]>): ParsedBlock[] {
  if (!extra.size) return blocks;
  const pages = [...extra.keys()].sort((a, b) => a - b);
  const out: ParsedBlock[] = [];
  let k = 0;
  for (const block of blocks) {
    while (k < pages.length && (block.page ?? 0) > (pages[k] ?? 0)) {
      out.push(...(extra.get(pages[k] ?? 0) ?? []));
      k++;
    }
    out.push(block);
  }
  for (; k < pages.length; k++) out.push(...(extra.get(pages[k] ?? 0) ?? []));
  return out;
}
