import type { SourcePassage } from './types.js';
import { findMarkerGroups } from './citations.js';

/*
 * "Quotes only": the check for answers written by a model too small to be trusted with wording.
 *
 * The usual verification checks that citations exist and that figures appear in the cited passage.
 * A tiny model can pass both and still say the opposite of the document ("closed" for "open").
 * So its answer is accepted only when every sentence is a quote of a passage it cites.
 */

/** Letters and digits only, lower case, single spaces: case, spacing, quotes and punctuation don't count as wording. */
function plainWords(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** A quote shorter than this many words says too little to be checked as a quote. */
const MIN_QUOTE_WORDS = 3;

/**
 * True when the answer only quotes: every sentence is followed by a citation, and its words appear
 * in a passage it cites, in the same order and without gaps. `content` uses `[n]` markers and
 * `citations` are the passages those numbers stand for.
 */
export function quotesItsSources(content: string, citations: readonly Pick<SourcePassage, 'marker' | 'content'>[]): boolean {
  const sourceWords = new Map(citations.map((c) => [c.marker, ` ${plainWords(c.content)} `]));
  const groups = findMarkerGroups(content);
  if (!groups.length) return false;
  let from = 0;
  let quoted = 0;
  for (const group of groups) {
    const claim = content.slice(from, group.start);
    from = group.end;
    const sources = group.numbers.flatMap((n) => sourceWords.get(n) ?? []);
    const isQuote = (text: string): boolean => {
      const words = plainWords(text);
      return words.split(' ').length >= MIN_QUOTE_WORDS && sources.some((source) => source.includes(` ${words} `));
    };
    const said = claim.replace(/^[\s.!?,;:]*(?:answer\s*:)?/i, '');
    if (!plainWords(said)) continue;
    // One quote that runs over several sentences, or several quotes from the same passage.
    const sentences = said.split(/(?<=[.!?])\s+|\n+/).filter((sentence) => plainWords(sentence));
    if (!isQuote(said) && !sentences.every(isQuote)) return false;
    quoted++;
  }
  // Anything after the last citation is a statement without a source.
  if (plainWords(content.slice(from))) return false;
  return quoted > 0;
}
