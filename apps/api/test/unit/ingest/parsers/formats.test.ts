import { describe, expect, it } from 'vitest';
import { parseDocument } from '../../../../src/ingest/parse.js';
import { parseCsv } from '../../../../src/ingest/parsers/csv.js';
import { decodeText, parseMarkdownText, stripInlineMarkdown } from '../../../../src/ingest/parsers/text.js';
import { cellText, formatDate, formatNumber } from '../../../../src/ingest/parsers/xlsx.js';
import { ParseError, type ParsedBlock } from '../../../../src/ingest/types.js';
import { allText, fixture, opts, tables } from './helpers.js';

function outline(blocks: readonly ParsedBlock[]): string[] {
  return blocks.map((b) => {
    switch (b.type) {
      case 'heading':
        return `h${b.level}:${b.text}`;
      case 'paragraph':
        return `p:${b.text}`;
      case 'list':
        return `${b.ordered ? 'ol' : 'ul'}:${b.items.join(' | ')}`;
      case 'table':
        return `table:${b.rows.length}x${(b.header ?? b.rows[0] ?? []).length}`;
    }
  });
}

describe('DOCX parser: handbook.docx', () => {
  it('keeps headings, lists and the table in order', async () => {
    const doc = await parseDocument(fixture('handbook.docx'), 'docx', opts('handbook.docx'));
    expect(doc.title).toBe('Employee Handbook');
    expect(doc.pageCount).toBeNull();
    expect(doc.blocks.every((b) => b.page === null)).toBe(true);
    expect(outline(doc.blocks)).toEqual([
      'h1:Employee Handbook',
      'p:Welcome to Acme Corp. This handbook summarises the rules and benefits that apply to every employee.',
      'h2:Working hours',
      'p:Core hours are 10:00 to 16:00, Monday to Friday. Outside core hours employees may choose when they work, as long as they complete 37.5 hours per week.',
      'h2:Leave',
      'p:Employees accrue 1.5 vacation days per month, which is 18 days per year. Up to 5 unused days can be carried over into the next year.',
      'ul:Annual leave | Sick leave | Parental leave',
      'p:To request leave:',
      'ol:Submit the request in the HR portal. | Wait for approval from your manager. | Record the leave in the team calendar.',
      'h2:Benefits',
      'p:Benefits start on the dates shown below.',
      'table:3x3',
      'h3:Contact',
      'p:Questions about this handbook go to hr@acme.example.',
    ]);
    const [table] = tables(doc);
    expect(table?.header).toEqual(['Benefit', 'Eligibility', 'Provider']);
    expect(table?.rows).toEqual([
      ['Health insurance', 'From day one', 'Northwind Health'],
      ['Pension plan', 'After 3 months', 'SafeFuture'],
      ['Gym membership', 'After probation', 'CityFit'],
    ]);
  });

  it('rejects a damaged DOCX and an old .doc file', async () => {
    const docx = fixture('handbook.docx');
    const err: unknown = await parseDocument(docx.subarray(0, 600), 'docx', opts('cut.docx')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ParseError);
    const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]);
    const message = async (buf: Buffer, kind: 'docx' | 'xlsx') => {
      const e: unknown = await parseDocument(buf, kind, opts(`file.${kind}`)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ParseError);
      return (e as ParseError).userMessage;
    };
    expect(await message(ole, 'docx')).toContain('old Word (.doc)');
    const encrypted = Buffer.concat([ole, Buffer.from('EncryptedPackage', 'utf16le')]);
    expect(await message(encrypted, 'xlsx')).toMatch(/password-protected/);
  });
});

describe('XLSX parser: inventory.xlsx', () => {
  it('turns each non-empty sheet into a table with formatted values', async () => {
    const doc = await parseDocument(fixture('inventory.xlsx'), 'xlsx', opts('inventory.xlsx'));
    const [stock, suppliers, ...rest] = tables(doc);
    expect(rest).toHaveLength(0);
    expect(stock?.caption).toBe('Stock');
    expect(stock?.header).toEqual(['SKU', 'Item', 'Quantity', 'Unit cost', 'Stock value', 'Last counted']);
    expect(stock?.rows).toEqual([
      ['NW-1001', 'Ergonomic Office Chair', '12', '$349.00', '$4,188.00', '2026-03-31'],
      ['NW-1002', 'Standing Desk Frame', '5', '$529.00', '$2,645.00', '2026-03-31'],
      ['NW-1003', 'Dual Monitor Arm', '20', '$129.00', '$2,580.00', '2026-04-02'],
      // A formula whose cached result is 0 must still show $0.00.
      ['NW-1005', 'Noise-cancelling Headset', '0', '$189.00', '$0.00', '2026-04-02'],
      ['Total', '', '', '', '$9,413.00', ''],
    ]);
    expect(suppliers?.caption).toBe('Suppliers');
    expect(suppliers?.header).toEqual(['Supplier', 'Contact', 'Email', 'Lead time (days)']);
    expect(suppliers?.rows[1]).toEqual(['Contoso Furniture', 'Luis Ortega', 'luis@contoso.example', '21']);
  });

  it('formats numbers, dates and rich values', () => {
    expect(formatNumber(1234.5, '$#,##0.00')).toBe('$1,234.50');
    expect(formatNumber(0.125, '0.0%')).toBe('12.5%');
    expect(formatNumber(1234567, '#,##0')).toBe('1,234,567');
    expect(formatNumber(0.1 + 0.2)).toBe('0.3');
    expect(formatDate(new Date(Date.UTC(2026, 2, 31)))).toBe('2026-03-31');
    expect(formatDate(new Date(Date.UTC(2026, 2, 31, 14, 5, 9)))).toBe('2026-03-31T14:05:09');
    expect(cellText(null)).toBe('');
    expect(cellText(true)).toBe('TRUE');
    expect(cellText({ richText: [{ text: 'Hello ' }, { text: 'world' }] })).toBe('Hello world');
    expect(cellText({ text: 'Acme', hyperlink: 'https://acme.example' })).toBe('Acme');
    expect(cellText({ error: '#DIV/0!' })).toBe('#DIV/0!');
  });

  it('rejects bytes that are not a workbook', async () => {
    await expect(parseDocument(Buffer.from('PK\u0003\u0004 not really a zip'), 'xlsx', opts('x.xlsx'))).rejects.toBeInstanceOf(
      ParseError,
    );
  });
});

describe('CSV parser: contacts.csv', () => {
  it('handles BOM, CRLF, quoted commas and escaped quotes', async () => {
    const doc = await parseDocument(fixture('contacts.csv'), 'csv', opts('contacts.csv'));
    const [table] = tables(doc);
    expect(table?.caption).toBe('contacts.csv');
    expect(table?.header).toEqual(['Name', 'Email', 'Phone', 'Department', 'City']);
    expect(table?.rows).toHaveLength(8);
    expect(table?.rows[0]).toEqual(['Alvarez, Maria', 'maria.alvarez@acme.example', '+1 555 0101', 'Finance', 'Chicago']);
    expect(table?.rows[2]?.[0]).toBe('Chen "CJ" Jun');
    expect(table?.rows.at(-1)).toEqual(['Hana Sato', 'hana.sato@acme.example', '+1 555 0108', 'Finance', 'New York']);
  });

  it('detects semicolon delimiters and pads ragged rows', () => {
    const doc = parseCsv(Buffer.from('Item;Price;Note\nTea;2,50\nCoffee;3,10;hot\n'), 'prices.csv');
    expect(doc.blocks[0]).toMatchObject({
      type: 'table',
      header: ['Item', 'Price', 'Note'],
      rows: [
        ['Tea', '2,50', ''],
        ['Coffee', '3,10', 'hot'],
      ],
    });
  });

  it('rejects a CSV without any content', async () => {
    await expect(parseDocument(Buffer.from('\n\n , \n'), 'csv', opts('blank.csv'))).rejects.toBeInstanceOf(ParseError);
  });
});

describe('Markdown and text parser', () => {
  it('parses notes.md into headings, lists, a table and a code paragraph', async () => {
    const doc = await parseDocument(fixture('notes.md'), 'md', opts('notes.md'));
    expect(doc.title).toBe('Project Falcon — Meeting Notes');
    expect(outline(doc.blocks)).toEqual([
      'h1:Project Falcon — Meeting Notes',
      'p:Meeting held on March 3, 2026 with the product, engineering and support teams.',
      'h2:Decisions',
      'ul:Launch date moved to May 4, 2026 | Budget approved: $120,000 | Support hours extended to 20:00 during launch week',
      'h2:Action items',
      'ol:Maria to update the rollout plan by March 10 | Dev team to fix the login bug (#482) | Support to draft the FAQ',
      'h2:Risks',
      'table:3x3',
      'h3:Notes',
      'p:The beta had 312 active users. Crash-free sessions reached 99.2% in the last week.',
      'p:# not a heading: this is a code block\ndeploy --env=staging',
    ]);
    expect(tables(doc)[0]?.rows[1]).toEqual(['Data migration issues', 'High', 'Dev team']);
  });

  it('strips inline markdown but keeps the words, link targets and snake_case names', () => {
    expect(stripInlineMarkdown('**Bold** and `code` with [a link](https://x.example) and ![logo](l.png)')).toBe(
      'Bold and code with a link (https://x.example) and logo',
    );
    expect(stripInlineMarkdown('set max_retry_count to 3')).toBe('set max_retry_count to 3');
  });

  it('handles setext headings, block quotes and nested bullets', () => {
    const blocks = parseMarkdownText('Title\n=====\n\n> Quoted text\n> continues here\n\n- one\n  - nested\n- two\n', 'md');
    expect(outline(blocks)).toEqual(['h1:Title', 'p:Quoted text continues here', 'ul:one | nested | two']);
  });

  it('decodes UTF-16 and Windows-1252 text', () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Café menu', 'utf16le')]);
    expect(decodeText(utf16)).toBe('Café menu');
    expect(decodeText(Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80, 0x35]))).toBe('Café €5');
    expect(decodeText(Buffer.from('﻿Hello', 'utf8'))).toBe('Hello');
  });

  it('parses plain text paragraphs and keeps every line of text', async () => {
    const text = 'QUARTERLY UPDATE\n\nRevenue grew 12% to $4.2 million.\nCosts were flat.\n\n1. Hire two engineers\n2. Open the Denver office\n';
    const doc = await parseDocument(Buffer.from(text), 'txt', opts('update.txt'));
    const out = allText(doc);
    expect(out).toContain('Revenue grew 12% to $4.2 million.');
    expect(out).toContain('Open the Denver office');
    expect(doc.blocks.some((b) => b.type === 'list' && b.ordered)).toBe(true);
  });

  it('rejects whitespace-only text files', async () => {
    await expect(parseDocument(Buffer.from('   \n\n\t'), 'txt', opts('blank.txt'))).rejects.toBeInstanceOf(ParseError);
  });
});
