/**
 * Filename normalisation used to suggest "is this a new version of X?" before uploading.
 *
 * "Q3 Report - FINAL v2 (1).pdf" and "q3_report_2024-10-01.docx" both normalise to "q3 report",
 * so the UI can offer to file the new upload as the next version of the existing document.
 */

const VERSION_WORDS = /\b(?:final|draft|latest|updated|update|revised|signed|clean|redline|new|old)\b/g;
const VERSION_MARKERS = /\b(?:v|ver|version|rev|revision)\s?\d+(?:[.]\d+)*\b/g;
const COPY_MARKERS = /\(\s*\d+\s*\)|\bcopy(?:\s+of)?\b/g;
const MONTHS =
  '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december)';
const DATE_PATTERNS: RegExp[] = [
  // 2024-01-31, 2024.01.31, 2024 01 31, 20240131
  /\b(?:19|20)\d{2}[-. /]?(?:0[1-9]|1[0-2])[-. /]?(?:0[1-9]|[12]\d|3[01])\b/g,
  // 31-01-2024, 1/31/24, 31.01.2024
  /\b\d{1,2}[-. /]\d{1,2}[-. /](?:19|20)?\d{2}\b/g,
  // 2024-01, 01-2024
  /\b(?:19|20)\d{2}[-. /](?:0[1-9]|1[0-2])\b/g,
  /\b(?:0[1-9]|1[0-2])[-. /](?:19|20)\d{2}\b/g,
  // Jan 2024, 31 January 2024, January 31 2024
  new RegExp(`\\b(?:\\d{1,2}\\s)?${MONTHS}\\s?(?:\\d{1,2}\\s?)?(?:19|20)\\d{2}\\b`, 'g'),
];

function collapse(text: string): string {
  return text
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripExtension(filename: string): string {
  const base = filename.replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  return dot > 0 && base.length - dot <= 9 ? base.slice(0, dot) : base;
}

/** Lowercase, strip extension, drop version/copy/date markers, collapse punctuation. */
export function normalizeDocumentName(filename: string): string {
  const base = stripExtension(filename).normalize('NFKC').toLowerCase();
  // Underscores count as word characters for \b; treat them as separators first.
  let s = base.replace(/_+/g, ' ');
  for (const re of DATE_PATTERNS) s = s.replace(re, ' ');
  s = s.replace(COPY_MARKERS, ' ').replace(VERSION_MARKERS, ' ').replace(VERSION_WORDS, ' ');
  const normalized = collapse(s);
  // "final.pdf" would normalise to nothing — fall back to the plain base name.
  return normalized || collapse(base.replace(/_+/g, ' ')) || base.trim();
}

function bigrams(text: string): Map<string, number> {
  const s = text.replace(/\s+/g, '');
  const out = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/** Sørensen–Dice coefficient over character bigrams (whitespace ignored), 0..1. */
export function diceSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const ga = bigrams(a);
  const gb = bigrams(b);
  let sizeA = 0;
  let sizeB = 0;
  for (const n of ga.values()) sizeA += n;
  for (const n of gb.values()) sizeB += n;
  if (sizeA === 0 || sizeB === 0) return 0;
  let overlap = 0;
  for (const [g, n] of ga) overlap += Math.min(n, gb.get(g) ?? 0);
  return (2 * overlap) / (sizeA + sizeB);
}

export const VERSION_MATCH_THRESHOLD = 0.8;

/** Similarity of two already-normalised name keys (1 = same name). */
export function nameKeySimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  return a === b ? 1 : diceSimilarity(a, b);
}
