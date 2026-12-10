/**
 * Figures (amounts, percentages, years, counts, dates) in answers and sources, normalised so that
 * "$5,000", "5000 USD" and "5,000.00" compare equal, "1.5 million" matches "1,500,000", and
 * "30 days" matches "thirty (30) days". Pure functions.
 */

export interface Figure {
  /** As written in the answer, e.g. "$5,000", "12.5%", "2024". */
  raw: string;
  /** Normalised values; the figure is supported when any of them occurs in a source. */
  values: string[];
}

const CURRENCY_PREFIX = String.raw`(?:[$€£₹¥]|\b(?:USD|EUR|GBP|INR|US\$|Rs\.?)\s?)`;
const SCALE_SUFFIX = String.raw`(?:k|m|mn|b|bn|thousand|million|billion|trillion|lakhs?|crores?)\b`;
const CURRENCY_SUFFIX = String.raw`(?:USD|EUR|GBP|INR|dollars?|euros?|pounds?|rupees?)\b`;
const PERCENT_SUFFIX = String.raw`(?:%|percent\b|per\s?cent\b)`;
const NUMBER_SOURCE =
  String.raw`(?<prefix>${CURRENCY_PREFIX}\s?)?` +
  String.raw`(?<num>\d+(?:[.,\u00A0\u202F\u2009]\d+)*)` +
  String.raw`(?<suffix>\s?(?:${PERCENT_SUFFIX}|${SCALE_SUFFIX}|${CURRENCY_SUFFIX}))?`;

const SCALES: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  m: 1e6,
  mn: 1e6,
  million: 1e6,
  b: 1e9,
  bn: 1e9,
  billion: 1e9,
  trillion: 1e12,
  lakh: 1e5,
  lakhs: 1e5,
  crore: 1e7,
  crores: 1e7,
  hundred: 1e2,
};

/** "007" → "7", "1.50" → "1.5", "2.0" → "2". Input: digits with at most one '.'. */
function canonical(value: string): string {
  const [intPart = '', fracPart = ''] = value.split('.');
  const int = intPart.replace(/^0+(?=\d)/, '');
  const frac = fracPart.replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}

const GROUP_SPACES = /[\u00A0\u202F\u2009]/g;

/** All plausible readings of a written number (separators are ambiguous across locales). */
function interpret(written: string): string[] {
  let s = written;
  if (/^\d{1,3}(?:[\u00A0\u202F\u2009]\d{3})+(?:[.,]\d+)?$/.test(s)) s = s.replace(GROUP_SPACES, '');
  // 1,234,567.89
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(s)) return [canonical(s.replace(/,/g, ''))];
  // 12,34,567 (Indian grouping)
  if (/^\d{1,2}(?:,\d{2})+,\d{3}(?:\.\d+)?$/.test(s)) return [canonical(s.replace(/,/g, ''))];
  // 1.234.567,89 (European grouping); "1.500" may also be the decimal 1.5
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(s)) {
    const european = canonical(s.replace(/\./g, '').replace(',', '.'));
    return /^\d+\.\d{3}$/.test(s) ? [european, canonical(s)] : [european];
  }
  if (/^\d+\.\d+$/.test(s)) return [canonical(s)];
  // "3,5" (European decimal) or a short list "3,5"
  if (/^\d+,\d{1,2}$/.test(s)) return [canonical(s.replace(',', '.')), ...s.split(',').map(canonical)];
  if (/^\d+$/.test(s)) return [canonical(s)];
  // Lists, version numbers and dates such as 15.01.2024: each part on its own.
  return s
    .split(/[.,\u00A0\u202F\u2009]/)
    .filter(Boolean)
    .map(canonical);
}

function scaled(values: string[], scaleWord: string): string[] {
  const factor = SCALES[scaleWord.toLowerCase()];
  if (!factor) return [];
  const out: string[] = [];
  for (const v of values) {
    const n = Number(v) * factor;
    if (!Number.isFinite(n) || n > 1e15) continue;
    out.push(canonical(String(Math.round(n * 1e6) / 1e6)));
  }
  return out;
}

interface NumberToken {
  raw: string;
  values: string[];
  isFigure: boolean;
}

function* numberTokens(text: string): Generator<NumberToken> {
  for (const m of text.matchAll(new RegExp(NUMBER_SOURCE, 'giu'))) {
    const num = m.groups?.num ?? '';
    if (!num) continue;
    const prefix = m.groups?.prefix ?? '';
    const suffix = (m.groups?.suffix ?? '').trim();
    const base = interpret(num);
    const values = [...base];
    const scaleWord = /^[a-z]+$/i.test(suffix) && SCALES[suffix.toLowerCase()] ? suffix : '';
    if (scaleWord) values.push(...scaled(base, scaleWord));
    const digits = num.replace(/\D/g, '').length;
    const isFigure =
      prefix.trim() !== '' || (suffix !== '' && !scaleWord) || /[.,]\d/.test(num) || digits >= 2 || !!scaleWord;
    yield { raw: m[0].trim(), values: [...new Set(values)], isFigure };
  }
}

/**
 * Figures in an answer sentence that must be backed by a cited source: currency amounts,
 * percentages, decimals, numbers with ≥ 2 digits (years, dates, counts). Single-digit plain
 * integers ("3 options") are not checked.
 */
export function extractFigures(text: string): Figure[] {
  const seen = new Set<string>();
  const out: Figure[] = [];
  for (const token of numberTokens(text)) {
    if (!token.isFigure || seen.has(token.raw)) continue;
    seen.add(token.raw);
    out.push({ raw: token.raw, values: token.values });
  }
  return out;
}

const SMALL_NUMBERS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven',
  'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const NUMBER_WORD_RE = new RegExp(
  String.raw`\b(?:(${TENS.join('|')})(?:[-\s](${SMALL_NUMBERS.slice(1, 10).join('|')}))?|(${SMALL_NUMBERS.join('|')}))` +
    String.raw`(?:\s+(hundred|thousand|million|billion))?\b`,
  'gi',
);

/** Every number written in a source (digits or number words), in all its normalised readings. */
export function collectNumbers(text: string): Set<string> {
  const out = new Set<string>();
  for (const token of numberTokens(text)) for (const v of token.values) out.add(v);
  for (const m of text.matchAll(NUMBER_WORD_RE)) {
    const [, tens, unit, small, scale] = m;
    let value: number;
    if (tens) value = (TENS.indexOf(tens.toLowerCase()) + 2) * 10 + (unit ? SMALL_NUMBERS.indexOf(unit.toLowerCase()) : 0);
    else value = SMALL_NUMBERS.indexOf((small ?? '').toLowerCase());
    if (value < 0) continue;
    out.add(String(value));
    if (scale) for (const v of scaled([String(value)], scale)) out.add(v);
  }
  return out;
}

export function figureIn(figure: Figure, numbers: ReadonlySet<string>): boolean {
  return figure.values.some((v) => numbers.has(v));
}
