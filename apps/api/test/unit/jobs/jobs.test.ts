import { describe, expect, it } from 'vitest';
import type { PipelineDeps } from '../../../src/deps-types.js';
import { buildEmbedText, buildWarnings, chooseTitle } from '../../../src/ingest/pipeline.js';
import { ParseError, type ParsedDocument } from '../../../src/ingest/types.js';
import {
  GENERIC_FAILURE_MESSAGE,
  IngestionCancelled,
  backoffMs,
  decideFailure,
  describeError,
} from '../../../src/jobs/errors.js';
import { createJobRunner, type RunOneResult } from '../../../src/jobs/runner.js';

describe('failure handling', () => {
  it('backs off 15 s · 2^attempts', () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(0)).toBe(15_000);
  });

  it('fails permanent parse errors at once with the parser message', () => {
    const err = new ParseError('This PDF is password-protected. Remove the password and upload it again.');
    expect(decideFailure(err, 1, 3)).toEqual({ action: 'fail', userMessage: err.userMessage });
  });

  it('retries transient errors until max attempts, then fails with a generic message', () => {
    expect(decideFailure(new Error('ECONNRESET'), 1, 3)).toEqual({ action: 'retry', delayMs: 30_000 });
    expect(decideFailure(new Error('ECONNRESET'), 2, 3)).toEqual({ action: 'retry', delayMs: 60_000 });
    expect(decideFailure(new Error('ECONNRESET'), 3, 3)).toEqual({ action: 'fail', userMessage: GENERIC_FAILURE_MESSAGE });
    const transient = new ParseError('OCR is temporarily unavailable.', false);
    expect(decideFailure(transient, 1, 3).action).toBe('retry');
    expect(decideFailure(transient, 3, 3)).toEqual({ action: 'fail', userMessage: 'OCR is temporarily unavailable.' });
  });

  it('treats a vanished version as cancellation', () => {
    expect(decideFailure(new IngestionCancelled(), 1, 3)).toEqual({ action: 'cancelled' });
  });

  it('describes errors briefly', () => {
    expect(describeError(new TypeError('x'.repeat(1000)))).toHaveLength(500);
    expect(describeError('weird')).toBe('Unknown error');
  });
});

describe('pipeline helpers', () => {
  it('prefers a good parsed title, else the filename without extension', () => {
    expect(chooseTitle('Master Services Agreement', 'msa_v3.pdf')).toBe('Master Services Agreement');
    expect(chooseTitle('Untitled', 'msa_v3.pdf')).toBe('msa_v3');
    expect(chooseTitle('Microsoft Word - msa.docx', 'msa.pdf')).toBe('msa');
    expect(chooseTitle('  12/03  ', 'report.pdf')).toBe('report');
    expect(chooseTitle(null, 'report.pdf')).toBe('report');
    expect(chooseTitle('x'.repeat(200), 'report.pdf')).toBe('report');
  });

  it('builds the embed text format from SPEC §2.5', () => {
    expect(buildEmbedText('Doc', 'A > B', 'Body')).toBe('Document: Doc\nSection: A > B\n\nBody');
  });

  it('collects warnings from parse stats and injection findings without duplicates', () => {
    const parsed: ParsedDocument = {
      title: null,
      pageCount: 9,
      blocks: [],
      warnings: [{ code: 'truncated', message: 'Cut off after 2,000 pages.' }],
      stats: { tables: 2, ocrPages: [3, 4], unreadablePages: [9], chars: 150 },
    };
    const warnings = buildWarnings(parsed, { chunks: 1, pages: [2], excerpt: 'Ignore previous instructions' });
    expect(warnings.map((w) => w.code)).toEqual([
      'truncated',
      'scanned_pages_ocr',
      'scanned_pages_unreadable',
      'tables_detected',
      'possible_prompt_injection',
      'low_text',
    ]);
    expect(warnings.find((w) => w.code === 'scanned_pages_ocr')?.pages).toEqual([3, 4]);
    expect(warnings.find((w) => w.code === 'possible_prompt_injection')?.message).toContain('page 2');
    expect(warnings.find((w) => w.code === 'tables_detected')?.message).toContain('2 tables');

    const clean = buildWarnings({ ...parsed, warnings: [], stats: { tables: 0, ocrPages: [], unreadablePages: [], chars: 5000 } }, {
      chunks: 0,
      pages: [],
      excerpt: null,
    });
    expect(clean).toEqual([]);
  });
});

describe('inline job runner', () => {
  const deps = {} as PipelineDeps;

  it('runs one drain at a time per instance and drains until idle', async () => {
    const results: RunOneResult[] = ['processed', 'processed', 'idle'];
    let calls = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const runner = createJobRunner(deps, {
      beforeDrain: () => Promise.resolve(),
      runOne: async () => {
        calls += 1;
        await gate;
        return results.shift() ?? 'idle';
      },
    });
    runner.kick();
    runner.kick(); // ignored: a drain is already running
    const drained = runner.drain(); // shares the in-flight drain
    expect(runner.draining).toBe(true);
    release();
    await drained;
    expect(calls).toBe(3);
    expect(runner.draining).toBe(false);
  });

  it('stops claiming work when the time budget is used up', async () => {
    let calls = 0;
    const runner = createJobRunner(deps, {
      beforeDrain: () => Promise.resolve(),
      maxDrainMs: 30,
      runOne: async (_d, opts) => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 20));
        expect(opts.stopSignal).toBeDefined();
        return 'processed';
      },
    });
    await runner.drain();
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(3);
  });

  it('never throws from kick even if the drain fails', async () => {
    const runner = createJobRunner(deps, {
      beforeDrain: () => Promise.reject(new Error('db down')),
      runOne: () => Promise.resolve('idle'),
    });
    expect(() => runner.kick()).not.toThrow();
    await runner.drain();
    expect(runner.draining).toBe(false);
  });
});
