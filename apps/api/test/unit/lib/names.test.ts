import { describe, expect, it } from 'vitest';
import {
  VERSION_MATCH_THRESHOLD,
  diceSimilarity,
  nameKeySimilarity,
  normalizeDocumentName,
  stripExtension,
} from '../../../src/lib/names.js';

describe('normalizeDocumentName', () => {
  it.each([
    ['Q3 Report - FINAL v2 (1).pdf', 'q3 report'],
    ['q3_report_2024-10-01.docx', 'q3 report'],
    ['Employee Handbook version 3 (draft).docx', 'employee handbook'],
    ['Copy of Budget 2025-01.xlsx', 'budget'],
    ['contract_v2.1_signed.pdf', 'contract'],
    ['Minutes 12.03.2024.md', 'minutes'],
    ['Policy rev 4 - updated.txt', 'policy'],
    ['Pricing (Jan 2024).csv', 'pricing'],
    ['Häuser & Co.md', 'häuser co'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeDocumentName(input)).toBe(expected);
  });

  it('falls back to the base name when everything would be stripped', () => {
    expect(normalizeDocumentName('final.pdf')).toBe('final');
    expect(normalizeDocumentName('v2.docx')).toBe('v2');
  });

  it('strips only a real extension and any path', () => {
    expect(stripExtension('C:\\docs\\report.final.pdf')).toBe('report.final');
    expect(stripExtension('.env')).toBe('.env');
    expect(stripExtension('archive.verylongextension')).toBe('archive.verylongextension');
  });
});

describe('similarity', () => {
  it('scores identical keys 1 and unrelated keys low', () => {
    expect(nameKeySimilarity('q3 report', 'q3 report')).toBe(1);
    expect(nameKeySimilarity('q3 report', 'travel expenses')).toBeLessThan(0.3);
    expect(nameKeySimilarity('', 'x')).toBe(0);
  });

  it('treats small spelling differences as the same document', () => {
    expect(diceSimilarity('employee handbook', 'employees handbook')).toBeGreaterThanOrEqual(VERSION_MATCH_THRESHOLD);
    expect(diceSimilarity('annual report', 'annual reports')).toBeGreaterThanOrEqual(VERSION_MATCH_THRESHOLD);
    expect(diceSimilarity('annual report', 'annual budget')).toBeLessThan(VERSION_MATCH_THRESHOLD);
  });

  it('ignores whitespace and counts repeated bigrams correctly', () => {
    expect(diceSimilarity('a b c', 'abc')).toBe(1);
    expect(diceSimilarity('aaaa', 'aa')).toBeCloseTo((2 * 1) / (3 + 1));
  });
});
