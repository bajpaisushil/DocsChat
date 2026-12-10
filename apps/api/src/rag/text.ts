/**
 * Small, dependency-free text helpers shared by retrieval, verification and the extractive
 * fallback. Pure functions only.
 */

/**
 * Postgres' `english` stop-word list plus words that are noise in questions about documents
 * ("what does the document say about …"). Used for keyword queries and word-overlap scores.
 */
export const STOPWORDS: ReadonlySet<string> = new Set(
  [
    // Postgres / Snowball english.stop
    'i me my myself we our ours ourselves you your yours yourself yourselves he him his himself she',
    'her hers herself it its itself they them their theirs themselves what which who whom this that',
    'these those am is are was were be been being have has had having do does did doing a an the and',
    'but if or because as until while of at by for with about against between into through during',
    'before after above below to from up down in out on off over under again further then once here',
    'there when where why how all any both each few more most other some such no nor not only own',
    'same so than too very s t can will just don should now',
    // question noise
    'please tell say says said explain describe according mention mentioned mentions regarding give',
    'show know would could also much many doc docs document documents file files uploaded whats ok',
    'okay thanks',
  ]
    .join(' ')
    .split(' '),
);

const WORD_RE = /[\p{L}\p{N}]+/gu;
const HAS_LETTER_RE = /\p{L}/u;
const HAS_DIGIT_RE = /\p{N}/u;

/** Lower-cased word tokens (letters/digits). */
export function words(text: string): string[] {
  return text.toLowerCase().match(WORD_RE) ?? [];
}

/** Number of tokens that contain a letter (numbers alone don't make a sentence "long"). */
export function countLetterWords(text: string): number {
  return words(text).filter((w) => HAS_LETTER_RE.test(w)).length;
}

/** Words that carry meaning: stop words and single letters removed, numbers kept. */
export function contentWords(text: string): string[] {
  return words(text).filter((w) => !STOPWORDS.has(w) && (w.length > 1 || HAS_DIGIT_RE.test(w)));
}

const SUFFIXES: ReadonlyArray<readonly [string, string]> = [
  ['ational', 'ate'],
  ['ations', ''],
  ['ation', ''],
  ['ments', ''],
  ['ment', ''],
  ['ities', ''],
  ['ity', ''],
  ['ings', ''],
  ['ing', ''],
  ['ness', ''],
  ['ions', ''],
  ['ion', ''],
  ['ies', 'y'],
  ['ied', 'y'],
  ['ers', ''],
  ['er', ''],
  ['ed', ''],
  ['ly', ''],
  ['s', ''],
];

/**
 * Deliberately crude stemmer for overlap scores ("terminate", "termination", "terminated" →
 * "termin"). Never used for display.
 */
export function stem(word: string): string {
  if (HAS_DIGIT_RE.test(word)) return word;
  let w = word;
  for (const [suffix, replacement] of SUFFIXES) {
    if (w.endsWith(suffix) && w.length - suffix.length >= 3) {
      w = w.slice(0, w.length - suffix.length) + replacement;
      break;
    }
  }
  if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1);
  return w.slice(0, 6);
}

export function stemmedContentWords(text: string): string[] {
  return contentWords(text).map(stem);
}

/**
 * Share of the (stemmed, distinct) content words of `text` that also occur in `reference`.
 * 0 when `text` has no content words.
 */
export function wordOverlap(text: string, reference: string | ReadonlySet<string>): number {
  const own = new Set(stemmedContentWords(text));
  if (own.size === 0) return 0;
  const ref = typeof reference === 'string' ? new Set(stemmedContentWords(reference)) : reference;
  let hit = 0;
  for (const w of own) if (ref.has(w)) hit++;
  return hit / own.size;
}

/** Overlap of two texts relative to the smaller one (near-duplicate detection). */
export function symmetricOverlap(a: string, b: string): number {
  const sa = new Set(stemmedContentWords(a));
  const sb = new Set(stemmedContentWords(b));
  const smaller = Math.min(sa.size, sb.size);
  if (smaller === 0) return 0;
  let hit = 0;
  for (const w of sa) if (sb.has(w)) hit++;
  return hit / smaller;
}

/** Same estimate the chunker uses: ~4 characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const ELLIPSIS = ' …';

/**
 * Cuts `text` to at most ~maxTokens (estimateTokens of the result never exceeds maxTokens),
 * preferring a line break or sentence end near the limit. Appends " …" when it cuts.
 */
export function truncateToTokens(text: string, maxTokens: number): string {
  const maxChars = Math.max(0, maxTokens * 4);
  if (text.length <= maxChars) return text;
  const limit = Math.max(0, maxChars - ELLIPSIS.length);
  const head = text.slice(0, limit);
  const floor = Math.floor(limit * 0.6);
  let cut = head.lastIndexOf('\n');
  if (cut < floor) {
    const sentenceEnd = Math.max(head.lastIndexOf('. '), head.lastIndexOf('? '), head.lastIndexOf('! '));
    cut = sentenceEnd >= floor ? sentenceEnd + 1 : -1;
  }
  if (cut < floor) {
    const space = head.lastIndexOf(' ');
    cut = space >= floor ? space : limit;
  }
  return head.slice(0, cut).trimEnd() + ELLIPSIS;
}

const SENTENCE_SEGMENTER = new Intl.Segmenter('en', { granularity: 'sentence' });

/** Sentences (Unicode sentence boundaries), untrimmed and in order. */
export function splitSentences(text: string): string[] {
  return Array.from(SENTENCE_SEGMENTER.segment(text), (s) => s.segment);
}

export function unique<T>(items: Iterable<T>): T[] {
  return [...new Set(items)];
}
