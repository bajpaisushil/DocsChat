import { describe, expect, it } from 'vitest';
import { detectFileKind, looksLikeText, zipEntryNames } from '../../../../src/ingest/detect.js';
import { finalizeDocument, parseDocument, stripControlChars } from '../../../../src/ingest/parse.js';
import type { DetectFileKindFn, ParseDocumentFn, ParsedDocument } from '../../../../src/ingest/types.js';
import { fixture } from './helpers.js';

// The exports must match the function contracts other modules import.
const detectContract: DetectFileKindFn = detectFileKind;
const parseContract: ParseDocumentFn = parseDocument;

describe('detectFileKind', () => {
  it.each([
    ['policy-v1.pdf', 'pdf'],
    ['encrypted.pdf', 'pdf'],
    ['scanned.pdf', 'pdf'],
    ['handbook.docx', 'docx'],
    ['inventory.xlsx', 'xlsx'],
    ['contacts.csv', 'csv'],
    ['notes.md', 'md'],
  ])('detects %s as %s', (name, kind) => {
    expect(detectContract(fixture(name), name)).toBe(kind);
  });

  it('trusts the content, not the extension, for binary formats', () => {
    expect(detectFileKind(fixture('policy-v1.pdf'), 'renamed.txt')).toBe('pdf');
    expect(detectFileKind(fixture('handbook.docx'), 'handbook.zip')).toBe('docx');
    expect(detectFileKind(fixture('inventory.xlsx'), 'inventory')).toBe('xlsx');
  });

  it('uses the extension for text formats', () => {
    const text = Buffer.from('Hello, world\nSecond line\n');
    expect(detectFileKind(text, 'readme.TXT')).toBe('txt');
    expect(detectFileKind(text, 'notes.markdown')).toBe('md');
    expect(detectFileKind(text, 'data.csv')).toBe('csv');
    expect(detectFileKind(text, 'script.sh')).toBeNull();
    expect(detectFileKind(text, 'no-extension')).toBeNull();
  });

  it('rejects unsupported and disguised binaries', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    expect(detectFileKind(png, 'image.txt')).toBeNull();
    const oleDoc = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]);
    expect(detectFileKind(oleDoc, 'old.doc')).toBeNull();
    // An empty .txt is still a text file; parseDocument then reports "This file is empty."
    expect(detectFileKind(Buffer.alloc(0), 'empty.txt')).toBe('txt');
    expect(detectFileKind(Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array<number>(18).fill(0)]), 'empty.docx')).toBeNull();
    const binaryText = Buffer.from([0x48, 0x69, 0x00, 0x00, 0x01, 0x02, 0x03]);
    expect(detectFileKind(binaryText, 'notes.txt')).toBeNull();
  });

  it('lists ZIP entries from the central directory', () => {
    const names = zipEntryNames(fixture('handbook.docx'));
    expect(names).toContain('[Content_Types].xml');
    expect(names).toContain('word/document.xml');
  });

  it('accepts UTF-16 and Windows-1252 text', () => {
    expect(looksLikeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Name,City\n', 'utf16le')]))).toBe(true);
    expect(looksLikeText(Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x0a]))).toBe(true);
  });
});

describe('parseDocument', () => {
  it('rejects an empty buffer with a friendly error', async () => {
    await expect(parseContract(Buffer.alloc(0), 'txt', { filename: 'a.txt', ocr: { enabled: false, maxPages: 0 } })).rejects.toMatchObject({
      name: 'ParseError',
      permanent: true,
    });
  });

  it('strips control characters but keeps tabs and newlines', () => {
    expect(stripControlChars('a\u0000b\u0007c\td\ne​f')).toBe('abc\td\ne​f');
  });

  it('finalizes stats and warnings', () => {
    const doc: ParsedDocument = {
      title: null,
      pageCount: 3,
      blocks: [
        { type: 'paragraph', page: 1, text: 'Short\u0000 text.' },
        { type: 'paragraph', page: 2, text: '   ' },
        { type: 'table', page: 2, header: ['A', 'B'], rows: [['1', '2']], pageEnd: 2 },
        { type: 'paragraph', page: 3, text: 'Scanned words', ocr: true },
      ],
      warnings: [],
      stats: { tables: 0, ocrPages: [3], unreadablePages: [2], chars: 0 },
    };
    const out = finalizeDocument(doc);
    expect(out.blocks).toHaveLength(3);
    expect(out.blocks[0]).toMatchObject({ text: 'Short text.' });
    expect(out.stats.tables).toBe(1);
    expect(out.stats.chars).toBeGreaterThan(10);
    const codes = out.warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(['scanned_pages_ocr', 'scanned_pages_unreadable', 'tables_detected', 'low_text']));
    expect(out.warnings.find((w) => w.code === 'scanned_pages_unreadable')?.pages).toEqual([2]);
  });
});
