/* ------------------------------------------------------------------------------------------------
 * Small text heuristics shared by the layout stages (and the DOCX/Markdown parsers).
 * ---------------------------------------------------------------------------------------------- */

export function wordCount(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

export interface ListMarker {
  ordered: boolean;
  /** Text after the marker. */
  rest: string;
}

const BULLET_RE = /^([•●▪◦‣∙·○■□➢►✓✔*–—-])\s+(\S.*)$/s;
const ORDERED_RE = /^(\(?(?:\d{1,3}|[a-zA-Z]|[ivxlcdmIVXLCDM]{1,6})[.)])\s+(\S.*)$/s;

/** Recognises bullet ("• text", "- text") and ordered ("1. text", "a) text", "(iv) text") list items. */
export function parseListMarker(text: string): ListMarker | null {
  const t = text.trim();
  const bullet = BULLET_RE.exec(t);
  if (bullet?.[2]) return { ordered: false, rest: bullet[2].trim() };
  const ordered = ORDERED_RE.exec(t);
  if (ordered?.[1] && ordered[2]) {
    // "A. Smith" style initials and "e.g." are not list markers.
    if (/^[A-Z]\.$/.test(ordered[1]) && /^[A-Z][a-z]+$/.test(ordered[2].split(/\s/)[0] ?? '') && wordCount(ordered[2]) <= 2) {
      return null;
    }
    return { ordered: true, rest: ordered[2].trim() };
  }
  return null;
}

export type NumberingKind = 'decimal' | 'part' | 'section' | 'appendix';

export interface Numbering {
  kind: NumberingKind;
  /** 1 for "1." / "ARTICLE IV"; 2 for "1.2"; 3 for "1.2.3". */
  depth: number;
  /** Heading text after the number, e.g. "Purpose" in "1. Purpose". */
  rest: string;
}

const ROMAN = '[IVXLCDM]{1,7}';
const PART_RE = new RegExp(`^(?:ARTICLE|Article|CHAPTER|Chapter|PART|Part)\\s+(?:\\d{1,3}|${ROMAN}|[A-Z])\\b[.:]?\\s*(.*)$`);
const SECTION_RE = /^(?:SECTION|Section|§)\s*\d{1,3}(?:\.\d{1,3})*\b[.:]?\s*(.*)$/;
const APPENDIX_RE = /^(?:APPENDIX|Appendix|ANNEX|Annex|SCHEDULE|Schedule|EXHIBIT|Exhibit)\s+(?:[A-Z]|\d{1,3}|[IVX]{1,4})\b[.:]?\s*(.*)$/;
const DECIMAL_RE = /^(\d{1,2}(?:\.\d{1,2}){0,4})(\.?)\s+(\S.*)$/;

/** Heading numbering patterns: 1. / 1.2 / 1.2.3 / Section 4 / ARTICLE IV / Appendix B. */
export function parseNumbering(text: string): Numbering | null {
  const t = text.trim();
  let m = PART_RE.exec(t);
  if (m) return { kind: 'part', depth: 1, rest: (m[1] ?? '').trim() };
  m = APPENDIX_RE.exec(t);
  if (m) return { kind: 'appendix', depth: 1, rest: (m[1] ?? '').trim() };
  m = SECTION_RE.exec(t);
  if (m) return { kind: 'section', depth: 1, rest: (m[1] ?? '').trim() };
  m = DECIMAL_RE.exec(t);
  if (m?.[1] && m[3]) {
    const parts = m[1].split('.');
    // "1 Purpose" (no dot, single number) is too ambiguous; "2024 Results" is a year.
    if (parts.length === 1 && m[2] !== '.') return null;
    if (Number(parts[0]) > 99) return null;
    return { kind: 'decimal', depth: parts.length, rest: m[3].trim() };
  }
  return null;
}

/** Mostly upper-case letters (≥ 4 letters, ≥ 90% upper case). */
export function isAllCaps(text: string): boolean {
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (letters.length < 4) return false;
  const upper = letters.replace(/[^\p{Lu}]/gu, '').length;
  return upper / letters.length >= 0.9;
}

/** Ends like a sentence (used to tell headings from prose and to find paragraph ends). */
export function endsSentence(text: string): boolean {
  return /[.!?…:;]["'”’)\]]*$/.test(text.trim());
}

/** Numbers, money, percentages, dates and codes such as "$1,250.00", "12%", "-3.5", "2026-01-31". */
export function looksNumeric(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^[(\-–+]?\s*[$€£¥₹]?\s*\d[\d,.\s]*(?:%|[kKmMbB]n?)?\)?$/.test(t)) return true;
  if (/^[$€£¥₹]\s*\d/.test(t)) return true;
  if (/^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/.test(t)) return true;
  const digits = t.replace(/[^\d]/g, '').length;
  const nonSpace = t.replace(/\s/g, '').length;
  return nonSpace > 0 && digits / nonSpace >= 0.6;
}

/**
 * Joins wrapped lines into one string: drops end-of-line hyphenation when the next line continues
 * the word in lower case ("exam-" + "ple" -> "example"), keeps real hyphens before capitals and digits.
 */
export function joinWrappedLines(lines: readonly string[]): string {
  let out = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!out) {
      out = line;
      continue;
    }
    if (/\p{L}-$/u.test(out) && /^\p{Ll}/u.test(line)) {
      out = out.slice(0, -1) + line;
    } else if (/[\p{L}\d]-$/u.test(out) && /^[\p{Lu}\d]/u.test(line)) {
      // A real hyphen at the end of the line ("Acme-" + "Northwind", "10-" + "12"): keep it, no space.
      out += line;
    } else if (/\u00ad$/.test(out)) {
      out = out.slice(0, -1) + line;
    } else {
      out += ' ' + line;
    }
  }
  return out;
}
