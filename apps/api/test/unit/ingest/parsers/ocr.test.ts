import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { OCR_LANG, ocrCacheDir, ocrTextToBlocks } from '../../../../src/ingest/ocr.js';
import { parseDocument } from '../../../../src/ingest/parse.js';
import { ParseError } from '../../../../src/ingest/types.js';
import { allText, fixture, opts } from './helpers.js';

const OCR_DATA = path.join(ocrCacheDir(), `${OCR_LANG}.traineddata`);

describe('ocrTextToBlocks', () => {
  it('splits paragraphs on blank lines, joins wrapped lines and drops page numbers', () => {
    const text = 'WAREHOUSE SAFETY\nNOTICE\n\nAll forklifts must be in-\nspected every 30 days.\n\n  12  \n\n~ .\n';
    expect(ocrTextToBlocks(text, 3)).toEqual([
      { type: 'paragraph', page: 3, text: 'WAREHOUSE SAFETY NOTICE', ocr: true },
      { type: 'paragraph', page: 3, text: 'All forklifts must be inspected every 30 days.', ocr: true },
    ]);
  });
});

describe('scanned PDFs', () => {
  it('fails with a clear message when OCR is off and the PDF has no text layer', async () => {
    const err: unknown = await parseDocument(fixture('scanned.pdf'), 'pdf', opts('scanned.pdf')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ParseError);
    expect((err as ParseError).userMessage).toMatch(/couldn't find any text/i);
  });

  it('reads scanned.pdf with OCR', async ({ skip, annotate }) => {
    // Needs the tesseract language data (downloaded by `prefetchOcrData()` / the Docker build).
    skip(!existsSync(OCR_DATA), `OCR language data not cached at ${OCR_DATA}`);
    const started = performance.now();
    const doc = await parseDocument(
      fixture('scanned.pdf'),
      'pdf',
      opts('scanned.pdf', { ocr: { enabled: true, maxPages: 5 } }),
    );
    await annotate(`OCR of 1 scanned page took ${Math.round(performance.now() - started)} ms`);
    expect(doc.stats.ocrPages).toEqual([1]);
    expect(doc.stats.unreadablePages).toEqual([]);
    expect(doc.blocks.every((b) => b.type === 'paragraph' && b.ocr === true && b.page === 1)).toBe(true);
    const text = allText(doc).replace(/\s+/g, ' ');
    expect(text).toContain('forklifts must be inspected every 30 days');
    expect(text).toMatch(/WAREHOUSE SAFETY NOTICE/);
    expect(doc.warnings.map((w) => w.code)).toContain('scanned_pages_ocr');
  });

  it('reports pages over the OCR cap as unreadable', async ({ skip }) => {
    skip(!existsSync(OCR_DATA), `OCR language data not cached at ${OCR_DATA}`);
    const err: unknown = await parseDocument(
      fixture('scanned.pdf'),
      'pdf',
      opts('scanned.pdf', { ocr: { enabled: true, maxPages: 0 } }),
    ).catch((e: unknown) => e);
    // The only page is over the cap, so nothing is readable.
    expect(err).toBeInstanceOf(ParseError);
  });
});
