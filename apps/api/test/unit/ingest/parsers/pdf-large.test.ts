import PDFDocument from 'pdfkit';
import { describe, expect, it } from 'vitest';
import { parseDocument } from '../../../../src/ingest/parse.js';
import { allText, fixture, opts, tables } from './helpers.js';

const PAGES = 200;
const REGIONS = ['North', 'South', 'East', 'West', 'Central', 'Coastal', 'Mountain', 'Lakes', 'Plains', 'Islands'];

/** A long, table-heavy report generated in memory (never written to disk). */
function buildLargePdf(): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'LETTER',
    margin: 72,
    bufferPages: true,
    info: { Title: 'Synthetic Regional Sales Report', CreationDate: new Date(Date.UTC(2026, 0, 1)) },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  for (let p = 1; p <= PAGES; p += 1) {
    if (p > 1) doc.addPage();
    doc.font('Helvetica').fontSize(8).text('Synthetic Regional Sales Report', 72, 36, { lineBreak: false });
    doc.text('Internal', 500, 36, { lineBreak: false });
    // Numbered headings at the same place on every page are content, not running headers.
    doc
      .font('Helvetica-Bold')
      .fontSize(14)
      .text(`${p}. Results for district ${100 + ((p * 37) % 97)}`, 72, 80, { lineBreak: false });
    doc
      .font('Helvetica')
      .fontSize(10)
      .text(
        `District ${p} reported steady demand this quarter. Orders were shipped on time in most regions, and the ` +
          `table below lists units and revenue for each region of the district. Figures are unaudited.`,
        72,
        108,
        { width: 468, lineGap: 4 },
      );
    let y = 190;
    doc.font('Helvetica-Bold').fontSize(9);
    doc.text('Region', 72, y, { lineBreak: false });
    doc.text('Units', 300, y, { width: 80, align: 'right', lineBreak: false });
    doc.text('Revenue', 420, y, { width: 100, align: 'right', lineBreak: false });
    doc.font('Helvetica');
    REGIONS.forEach((region, r) => {
      y += 16;
      const units = (p * 37 + r * 11) % 900;
      doc.text(`${region} ${p}`, 72, y, { lineBreak: false });
      doc.text(String(units), 300, y, { width: 80, align: 'right', lineBreak: false });
      doc.text(`$${(units * 12.5).toFixed(2)}`, 420, y, { width: 100, align: 'right', lineBreak: false });
    });
    doc.fontSize(10).text(`Notes for district ${p}: returns stayed below two percent.`, 72, y + 40, { lineBreak: false });
  }
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(i);
    doc.font('Helvetica').fontSize(8).text(`Page ${i + 1} of ${range.count}`, 280, 740, { lineBreak: false });
  }
  doc.end();
  return done;
}

describe('large PDFs', () => {
  it(`parses a ${PAGES}-page table-heavy PDF page by page`, { timeout: 300_000 }, async ({ annotate }) => {
    const generated = performance.now();
    const buf = await buildLargePdf();
    const genMs = performance.now() - generated;

    const progress: number[] = [];
    const started = performance.now();
    const doc = await parseDocument(buf, 'pdf', opts('large.pdf', { onProgress: (f) => progress.push(f) }));
    const parseMs = performance.now() - started;
    await annotate(
      `${PAGES}-page PDF (${Math.round(buf.length / 1024)} KB): generated in ${Math.round(genMs)} ms, parsed in ` +
        `${Math.round(parseMs)} ms (${(parseMs / PAGES).toFixed(1)} ms/page), heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB`,
    );

    expect(doc.pageCount).toBe(PAGES);
    expect(doc.title).toBe('Synthetic Regional Sales Report');
    const found = tables(doc);
    expect(found).toHaveLength(PAGES);
    for (const [i, table] of found.entries()) {
      expect(table.page).toBe(i + 1);
      expect(table.header).toEqual(['Region', 'Units', 'Revenue']);
      expect(table.rows).toHaveLength(REGIONS.length);
    }
    expect(found[149]?.rows[3]).toEqual(['West 150', String((150 * 37 + 33) % 900), `$${(((150 * 37 + 33) % 900) * 12.5).toFixed(2)}`]);
    const text = allText(doc);
    expect(text).not.toContain('Synthetic Regional Sales Report\n');
    expect(text).not.toMatch(/Page \d+ of 200/);
    expect(text).not.toMatch(/^Internal$/m);
    const headings = doc.blocks.filter((b) => b.type === 'heading');
    expect(headings).toHaveLength(PAGES);
    expect(headings[41]).toMatchObject({ page: 42, level: 1, text: `42. Results for district ${100 + ((42 * 37) % 97)}` });
    expect(progress.length).toBeGreaterThan(PAGES / 2);
    expect(progress.at(-1)).toBe(1);
  });

  it('parses policy-v1.pdf quickly when warm', async ({ annotate }) => {
    const buf = fixture('policy-v1.pdf');
    await parseDocument(buf, 'pdf', opts('policy-v1.pdf'));
    const runs: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const started = performance.now();
      await parseDocument(buf, 'pdf', opts('policy-v1.pdf'));
      runs.push(performance.now() - started);
    }
    await annotate(`policy-v1.pdf warm parse: ${runs.map((ms) => Math.round(ms)).join(' / ')} ms`);
    expect(Math.min(...runs)).toBeLessThan(5_000);
  });
});
