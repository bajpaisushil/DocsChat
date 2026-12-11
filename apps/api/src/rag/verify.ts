import type { AnswerStatus, SentenceCheck, SentenceFlag } from '@docschat/shared';
import type { Reranker } from '../ml/types.js';
import { findMarkerGroups, rewriteMarkers } from './citations.js';
import { collectNumbers, extractFigures, figureIn, type Figure } from './figures.js';
import { pageLabel, parseNotFound } from './prompts.js';
import { countLetterWords, splitSentences, stemmedContentWords, unique, wordOverlap } from './text.js';
import type { SourcePassage, VerificationOutcome } from './types.js';

/* ================================================================================================
 * Post-generation verification (spec §6)
 *
 *   1. citation markers → valid ones renumbered 1..n by first use, invalid ones removed (flagged)
 *   2. answer → statements (sentences; list items and table rows are kept whole)
 *   3. uncited statements inherit the citations of the next cited statement in their paragraph
 *   4. every figure must appear in a cited source
 *   5. the cited passage must support the statement (cross-encoder, or word overlap without one)
 *   6. status: verified | partial | unverified | not_found
 * ============================================================================================== */

export const VERIFY_TUNING = {
  /** Best cross-encoder logit (statement vs cited passage) below this → weak_support. */
  weakSupportLogit: -4,
  /** Without a reranker: share of the statement's content words found in the cited passages. */
  weakSupportOverlap: 0.25,
  /** Statements with fewer words are not claims unless they contain figures. */
  minClaimWords: 4,
};

/** Shown when the model replied NOT_FOUND without an explanation. */
export const DEFAULT_NOT_FOUND_TEXT = "I couldn't find the answer to that in your documents.";

// Placeholders for invalid markers during analysis: private-use characters, never produced by models
// (and stripped from the input first, so they cannot collide).
const INVALID_OPEN = '\uE000';
const INVALID_CLOSE = '\uE001';
const PRIVATE_USE_RE = /[\uE000-\uF8FF]/g;
const VALID_MARKER_RE = /\[(\d{1,2})\]/g;
const INVALID_MARKER_RE = /\uE000(\d+)\uE001/g;
const ANY_MARKER_RE = /\[\d{1,2}\]|\uE000\d+\uE001/g;
const LEADING_MARKERS_RE = /^(?:\s*(?:\[\d{1,2}\]|\uE000\d+\uE001))+/;
const HAS_WORD_RE = /[\p{L}\p{N}]/u;

/* ------------------------------------------------------------------------------------------------
 * Statements
 * ---------------------------------------------------------------------------------------------- */

type UnitKind = 'sentence' | 'item' | 'row' | 'header' | 'heading';
/** claim = full checks; short = citation + figure checks only (too terse to judge support). */
type Role = 'skip' | 'claim' | 'short';

interface Unit {
  kind: UnitKind;
  /** Analysis text: renumbered markers "[m]" and invalid-marker placeholders. */
  text: string;
  /** Renumbered markers written in this statement. */
  own: number[];
  /** Original numbers of markers that matched no source. */
  invalid: number[];
  inherited: number[];
  /** Display text: no markers, no markdown decoration. */
  clean: string;
  figures: Figure[];
  role: Role;
  /** An uncited statement about what the documents don't say ("The lease doesn't mention pets."). */
  absence: boolean;
}

interface Block {
  kind: 'prose' | 'list' | 'table' | 'heading';
  units: Unit[];
}

/**
 * A thin or no-break space between digit groups ("100\u202F000") is a thousands separator. It has to
 * survive the whitespace clean-up below, or the figure check reads two numbers, "100" and "000".
 */
const GROUP_SPACE_RE = /(?<=\d)[\u00A0\u202F\u2009](?=\d{3}(?!\d))/g;
const GROUP_SPACE_HOLD = '\uE002';

function cleanText(kind: UnitKind, text: string): string {
  let t = text.replace(ANY_MARKER_RE, ' ').replace(GROUP_SPACE_RE, GROUP_SPACE_HOLD);
  if (kind === 'row' || kind === 'header') {
    t = t
      .split('|')
      .map((cell) => cell.trim())
      .filter(Boolean)
      .join('; ');
  }
  return t
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replaceAll(GROUP_SPACE_HOLD, '\u202F')
    .trim();
}

function makeUnit(kind: UnitKind, text: string): Unit {
  const clean = cleanText(kind, text);
  return {
    kind,
    text,
    own: unique(Array.from(text.matchAll(VALID_MARKER_RE), (m) => Number(m[1]))),
    invalid: unique(Array.from(text.matchAll(INVALID_MARKER_RE), (m) => Number(m[1]))),
    inherited: [],
    clean,
    figures: extractFigures(clean),
    role: 'skip',
    absence: false,
  };
}

/** Sentences of a paragraph. Markers that ICU puts at the start of the next sentence ("…days. [1] The…") and marker-only fragments go back to the sentence they follow. */
function proseUnits(paragraph: string): Unit[] {
  const texts: string[] = [];
  for (const segment of splitSentences(paragraph)) {
    let s = segment;
    const lead = LEADING_MARKERS_RE.exec(s);
    if (lead && texts.length) {
      texts[texts.length - 1] += ` ${lead[0].trim()}`;
      s = s.slice(lead[0].length);
    }
    if (!s.trim()) continue;
    if (texts.length && !HAS_WORD_RE.test(s.replace(ANY_MARKER_RE, ''))) {
      texts[texts.length - 1] += ` ${s.trim()}`;
      continue;
    }
    texts.push(s.trim());
  }
  return texts.map((t) => makeUnit('sentence', t));
}

const FENCE_RE = /^\s*(?:```|~~~)/;
const HEADING_RE = /^\s{0,3}#{1,6}\s/;
const BOLD_LINE_RE = /^\s*(\*\*|__)[^*_\n]+\1\s*:?\s*$/;
const RULE_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const TABLE_ROW_RE = /^\s*\|[^|]*\|/;
const LIST_ITEM_RE = /^\s*(?:[-*+•]|\d{1,3}[.)])\s+/;
const QUOTE_RE = /^\s*>\s?/;

/** Markdown → blocks of statements. Code blocks and rules are ignored. */
function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let prose: string[] = [];
  let items: string[] | null = null;
  let blankAfterItem = false;
  let rows: Array<{ line: string; header: boolean }> | null = null;
  let inFence = false;

  const flushProse = (): void => {
    if (prose.length) blocks.push({ kind: 'prose', units: proseUnits(prose.join('\n')) });
    prose = [];
  };
  const flushList = (): void => {
    if (items?.length) blocks.push({ kind: 'list', units: items.map((t) => makeUnit('item', t)) });
    items = null;
  };
  const flushTable = (): void => {
    if (rows?.length) {
      blocks.push({ kind: 'table', units: rows.map((r) => makeUnit(r.header ? 'header' : 'row', r.line)) });
    }
    rows = null;
  };
  const flushAll = (): void => {
    flushProse();
    flushList();
    flushTable();
  };

  for (const rawLine of text.split('\n')) {
    if (FENCE_RE.test(rawLine)) {
      flushAll();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const line = rawLine.replace(QUOTE_RE, '');
    if (!line.trim()) {
      flushProse();
      flushTable();
      if (items) blankAfterItem = true;
      continue;
    }
    if (RULE_RE.test(line)) {
      flushAll();
      continue;
    }
    if (HEADING_RE.test(line) || BOLD_LINE_RE.test(line)) {
      flushAll();
      blocks.push({ kind: 'heading', units: [makeUnit('heading', line)] });
      continue;
    }
    if (line.includes('|') && TABLE_SEPARATOR_RE.test(line)) {
      flushProse();
      flushList();
      const last = rows?.at(-1);
      if (last) last.header = true;
      continue;
    }
    if (TABLE_ROW_RE.test(line)) {
      flushProse();
      flushList();
      (rows ??= []).push({ line, header: false });
      continue;
    }
    if (LIST_ITEM_RE.test(line)) {
      flushProse();
      flushTable();
      (items ??= []).push(line.replace(LIST_ITEM_RE, ''));
      blankAfterItem = false;
      continue;
    }
    const openItems: string[] | null = items;
    if (openItems && openItems.length && (!blankAfterItem || /^\s{2,}/.test(rawLine))) {
      // Continuation of the current list item.
      openItems[openItems.length - 1] += ` ${line.trim()}`;
      continue;
    }
    flushList();
    flushTable();
    prose.push(line);
  }
  flushAll();
  return blocks;
}

/* ------------------------------------------------------------------------------------------------
 * Which statements are claims
 * ---------------------------------------------------------------------------------------------- */

const META_RE =
  /^(?:here(?:'s|’s| is| are)\b|below (?:is|are)\b|the following\b|based on (?:the|your|these) (?:provided )?(?:documents?|sources?|passages?|information|context)[,.]?$|i hope\b|let me know\b|feel free\b)/i;

const DOC_SUBJECT = String.raw`(?:documents?|sources?|passages?|texts?|files?|records?|contract|agreement|policy|report|manual|it|they|this|these|neither|none)`;
const TEXT_VERBS = String.raw`(?:mention|specify|say|state|cover|address|discuss|define|indicate|detail|set out|explain|clarify|reference)`;
const GENERIC_VERBS = String.raw`(?:include|contain|provide|list|give|show)`;
const ABSENCE_RES: readonly RegExp[] = [
  new RegExp(String.raw`\b(?:do|does|did)(?:n['’]t| not)\s+(?:\w+ly\s+)?${TEXT_VERBS}`, 'i'),
  new RegExp(String.raw`\b${DOC_SUBJECT}\b[^.]{0,40}?\b(?:do|does|did)(?:n['’]t| not)\s+(?:\w+ly\s+)?${GENERIC_VERBS}`, 'i'),
  /\b(?:is|are|was|were)(?:n['’]t| not)\s+(?:\w+ly\s+)?(?:mentioned|specified|stated|addressed|discussed|defined|described|set out|explained|clarified|detailed)\b/i,
  /\bno (?:specific |further |other |explicit |additional )?(?:information|mention|details?|data|reference|indication)\b/i,
  /\b(?:could|can)(?:n['’]t|not| not)\s+(?:find|locate|determine|confirm)\b/i,
  /\bnot (?:in|covered (?:by|in)|found in|part of|available in) (?:the|your|these|any) (?:provided )?(?:documents?|sources?|passages?|texts?|files?)\b/i,
];

function isAbsenceStatement(text: string): boolean {
  return ABSENCE_RES.some((re) => re.test(text));
}

function classify(unit: Unit): void {
  if (unit.kind === 'heading' || unit.kind === 'header') return;
  const text = unit.clean;
  if (!HAS_WORD_RE.test(text) || /NOT_FOUND/i.test(text) || /[:：]$/.test(text) || /\?$/.test(text)) return;
  const hasFigures = unit.figures.length > 0;
  const uncited = unit.own.length === 0 && unit.invalid.length === 0;
  if (uncited && isAbsenceStatement(text)) {
    unit.absence = true;
    return;
  }
  if (uncited && !hasFigures && META_RE.test(text)) return;
  const words = countLetterWords(text);
  if (unit.kind === 'row') {
    // Table rows are terse: check citations and figures, not "support".
    if (hasFigures || words >= VERIFY_TUNING.minClaimWords) unit.role = 'short';
    return;
  }
  if (words >= VERIFY_TUNING.minClaimWords) unit.role = 'claim';
  else if (hasFigures) unit.role = 'short';
}

/* ------------------------------------------------------------------------------------------------
 * Citation inheritance
 * ---------------------------------------------------------------------------------------------- */

function needsCitation(unit: Unit): boolean {
  return unit.role !== 'skip' && unit.own.length === 0 && unit.inherited.length === 0 && unit.invalid.length === 0;
}

/** "A. B. C [1]." → A and B inherit [1] (the next cited statement in the same paragraph). */
function inheritWithinBlock(block: Block): void {
  let carry: number[] = [];
  for (let i = block.units.length - 1; i >= 0; i--) {
    const unit = block.units[i] as Unit;
    if (unit.kind === 'header') continue;
    if (unit.own.length) {
      carry = unit.own;
      continue;
    }
    if (needsCitation(unit) && carry.length) unit.inherited = carry;
  }
}

function isCitationLine(block: Block | undefined): number[] {
  if (!block || block.kind !== 'prose' || block.units.length !== 1) return [];
  const unit = block.units[0] as Unit;
  return HAS_WORD_RE.test(unit.clean) ? [] : unit.own;
}

/**
 * Lists and tables may take their citations from the paragraph's end (a citation-only line right
 * after them), from a table's header row, or from a lead-in line ending with ':' right before them.
 */
function inheritAcrossBlocks(blocks: Block[]): void {
  blocks.forEach((block, index) => {
    const pending = block.units.filter(needsCitation);
    if (!pending.length) return;
    let markers = isCitationLine(blocks[index + 1]);
    if (!markers.length && (block.kind === 'list' || block.kind === 'table')) {
      const header = block.units.find((u) => u.kind === 'header');
      if (header?.own.length) markers = header.own;
      const leadIn = blocks[index - 1]?.units.at(-1);
      if (!markers.length && leadIn && /:$/.test(leadIn.clean) && leadIn.own.length) markers = leadIn.own;
    }
    if (markers.length) for (const unit of pending) unit.inherited = markers;
  });
}

/* ------------------------------------------------------------------------------------------------
 * Checks
 * ---------------------------------------------------------------------------------------------- */

function markerList(markers: number[]): string {
  return markers.map((m) => `[${m}]`).join('');
}

function citedLabel(markers: number[]): string {
  return `${markers.length === 1 ? 'source' : 'sources'} ${markerList(markers)}`;
}

/** Passage text for the support check, split into overlapping windows the cross-encoder can read whole. */
function passageWindows(source: SourcePassage): string[] {
  const text = source.sectionPath ? `${source.sectionPath}\n${source.content}` : source.content;
  if (text.length <= 1800) return [text];
  const windows: string[] = [];
  for (let start = 0; start < text.length; start += 1200) {
    windows.push(text.slice(start, start + 1600));
    if (start + 1600 >= text.length) break;
  }
  return windows;
}

class Checker {
  private readonly numberCache = new Map<number, Set<string>>();
  private readonly wordCache = new Map<number, Set<string>>();
  private rerankerFailed = false;
  usedOverlap = false;

  constructor(
    /** All sources given to the model, by their ORIGINAL marker. */
    private readonly sources: SourcePassage[],
    /** original marker → renumbered marker, for sources cited somewhere in the answer. */
    private readonly renumbered: ReadonlyMap<number, number>,
    /** renumbered marker → source (as given to the model, i.e. with its ORIGINAL marker). */
    private readonly cited: ReadonlyMap<number, SourcePassage>,
    private readonly reranker: Reranker | null,
  ) {}

  private numbers(source: SourcePassage): Set<string> {
    let set = this.numberCache.get(source.marker);
    if (!set) {
      const pages = [source.pageStart, source.pageEnd, source.versionNumber].filter((n) => n != null).join(' ');
      set = collectNumbers(`${source.documentTitle}\n${source.sectionPath}\n${pages}\n${source.content}`);
      this.numberCache.set(source.marker, set);
    }
    return set;
  }

  private words(source: SourcePassage): Set<string> {
    let set = this.wordCache.get(source.marker);
    if (!set) {
      set = new Set(stemmedContentWords(`${source.documentTitle} ${source.sectionPath} ${source.content}`));
      this.wordCache.set(source.marker, set);
    }
    return set;
  }

  private describe(source: SourcePassage): string {
    const marker = this.renumbered.get(source.marker);
    if (marker) return `source [${marker}]`;
    const page = pageLabel(source.pageStart, source.pageEnd);
    return `another passage (“${source.documentTitle}”${page ? `, p. ${page}` : ''})`;
  }

  private async isWeak(statement: string, cited: SourcePassage[]): Promise<boolean> {
    if (stemmedContentWords(statement).length === 0) return false;
    if (this.reranker && !this.rerankerFailed) {
      try {
        const windows = cited.flatMap(passageWindows);
        const scores = await this.reranker.score(statement, windows);
        if (scores.length === windows.length && scores.every((s) => Number.isFinite(s))) {
          return Math.max(...scores) < VERIFY_TUNING.weakSupportLogit;
        }
      } catch {
        // fall through to word overlap
      }
      this.rerankerFailed = true;
    }
    this.usedOverlap = true;
    const reference = new Set(cited.flatMap((s) => [...this.words(s)]));
    return wordOverlap(statement, reference) < VERIFY_TUNING.weakSupportOverlap;
  }

  async check(unit: Unit): Promise<SentenceCheck | null> {
    const flags: SentenceFlag[] = [];
    const details: string[] = [];
    if (unit.invalid.length) {
      flags.push('invalid_citation');
      const many = unit.invalid.length > 1;
      details.push(
        `Cited ${many ? 'sources' : 'source'} ${markerList(unit.invalid)} ${many ? "don't" : "doesn't"} exist, so the citation was removed.`,
      );
    }
    if (unit.role === 'skip') {
      return flags.length ? { text: unit.clean, markers: unit.own, flags, detail: details.join(' ') } : null;
    }

    const markers = unit.own.length ? unit.own : unit.inherited;
    const cited = markers.flatMap((m) => {
      const source = this.cited.get(m);
      return source ? [source] : [];
    });
    if (!cited.length) {
      flags.push('uncited');
      if (!unit.invalid.length) details.push('This statement has no citation.');
    }

    for (const figure of unit.figures) {
      if (cited.some((s) => figureIn(figure, this.numbers(s)))) continue;
      const elsewhere = this.sources.find((s) => !cited.includes(s) && figureIn(figure, this.numbers(s)));
      if (!cited.length && elsewhere) {
        details.push(`“${figure.raw}” appears in ${this.describe(elsewhere)}, but the statement doesn't cite it.`);
        continue;
      }
      if (!flags.includes('number_not_in_source')) flags.push('number_not_in_source');
      if (!cited.length) details.push(`“${figure.raw}” does not appear in any of the sources.`);
      else {
        const hint = elsewhere ? ` (it appears in ${this.describe(elsewhere)}, which isn't cited here)` : '';
        details.push(`“${figure.raw}” does not appear in ${citedLabel(markers)}${hint}.`);
      }
    }

    if (unit.role === 'claim' && cited.length && (await this.isWeak(unit.clean, cited))) {
      flags.push('weak_support');
      const label = citedLabel(markers);
      details.push(`${label.charAt(0).toUpperCase()}${label.slice(1)} doesn't clearly support this statement.`);
    }

    if (!flags.length) return null;
    const check: SentenceCheck = { text: unit.clean, markers, flags };
    if (details.length) check.detail = details.join(' ');
    return check;
  }
}

/** Drops C0 control characters (except tab/newline/CR) and DEL from model output. */
function withoutControlChars(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 32 ? code !== 127 : ch === '\t' || ch === '\n' || ch === '\r') out += ch;
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Entry point
 * ---------------------------------------------------------------------------------------------- */

/**
 * Verifies a generated answer against the numbered sources the model was given. Returns the
 * answer with invalid markers removed and valid ones renumbered 1..n by first appearance, the
 * cited sources (renumbered), and the verification verdict. Never throws for reranker failures.
 */
export async function verifyAnswer(
  text: string,
  sources: SourcePassage[],
  deps: { reranker: Reranker | null },
): Promise<VerificationOutcome> {
  const notFound = parseNotFound(text);
  if (notFound !== null) {
    return {
      content: notFound || DEFAULT_NOT_FOUND_TEXT,
      citations: [],
      verification: { status: 'not_found', checkedSentences: 0, flagged: [], notes: [] },
    };
  }

  const input = withoutControlChars(text).replace(PRIVATE_USE_RE, '').replace(/NOT_FOUND:[ \t]*/g, '');
  const byMarker = new Map(sources.map((s) => [s.marker, s]));

  // 1. Renumber valid markers by first appearance.
  const renumbered = new Map<number, number>();
  for (const group of findMarkerGroups(input)) {
    for (const n of group.numbers) if (byMarker.has(n) && !renumbered.has(n)) renumbered.set(n, renumbered.size + 1);
  }
  let removedMarkers = 0;
  const content = rewriteMarkers(input, (group) => {
    removedMarkers += group.numbers.filter((n) => !byMarker.has(n)).length;
    return unique(group.numbers.flatMap((n) => renumbered.get(n) ?? []))
      .sort((a, b) => a - b)
      .map((m) => `[${m}]`)
      .join('');
  }).trim();
  const analysis = rewriteMarkers(input, (group) =>
    group.numbers
      .map((n) => {
        const m = renumbered.get(n);
        return m ? `[${m}]` : `${INVALID_OPEN}${n}${INVALID_CLOSE}`;
      })
      .join(''),
  );
  const citations: SourcePassage[] = [...renumbered.entries()]
    .sort((a, b) => a[1] - b[1])
    .flatMap(([original, marker]) => {
      const source = byMarker.get(original);
      return source ? [{ ...source, marker }] : [];
    });

  // 2–3. Statements, roles, inherited citations.
  const blocks = parseBlocks(analysis);
  for (const block of blocks) for (const unit of block.units) classify(unit);
  for (const block of blocks) inheritWithinBlock(block);
  inheritAcrossBlocks(blocks);
  const units = blocks.flatMap((b) => b.units);

  // 4–5. Checks.
  const citedByNewMarker = new Map<number, SourcePassage>();
  for (const [original, marker] of renumbered) {
    const source = byMarker.get(original);
    if (source) citedByNewMarker.set(marker, source);
  }
  const checker = new Checker(sources, renumbered, citedByNewMarker, deps.reranker);
  const flagged: SentenceCheck[] = [];
  let checkedSentences = 0;
  for (const unit of units) {
    if (unit.role !== 'skip') checkedSentences++;
    const check = await checker.check(unit);
    if (check) flagged.push(check);
  }

  // 6. Status.
  let status: AnswerStatus;
  if (renumbered.size === 0) {
    status = checkedSentences === 0 && units.some((u) => u.absence) ? 'not_found' : 'unverified';
  } else {
    status = flagged.length ? 'partial' : 'verified';
  }

  const notes: string[] = [];
  if (removedMarkers) {
    notes.push(`Removed ${removedMarkers} citation${removedMarkers === 1 ? '' : 's'} to sources that don't exist.`);
  }
  if (status === 'unverified' && checkedSentences > 0) {
    notes.push('The answer has no usable citations, so it could not be checked against your documents.');
  }
  if (checker.usedOverlap) {
    notes.push("Support was checked by word overlap because the relevance model wasn't available.");
  }

  return { content, citations, verification: { status, checkedSentences, flagged, notes } };
}
