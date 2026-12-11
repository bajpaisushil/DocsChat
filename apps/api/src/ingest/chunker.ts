import type {
  ChunkDraft,
  ChunkOptions,
  HeadingBlock,
  ListBlock,
  ParagraphBlock,
  ParsedDocument,
  TableBlock,
} from './types.js';

/* ================================================================================================
 * Chunking (docs/SPEC.md §2.5): ParsedDocument → ChunkDraft[]. Pure and deterministic.
 *
 *  - Headings are not content of their own: they form a stack whose first three levels become the
 *    chunk's `sectionPath` ("A > B > C", each level ≤ 80 chars).
 *  - Prose (paragraphs, lists) is packed up to ~targetTokens and never beyond maxTokens. Splits
 *    only happen between sentences / list items; the last ≤ overlapTokens of whole sentences are
 *    repeated at the start of the next chunk of the same section.
 *  - A heading of one of the document's two top heading levels always starts a new chunk. A deeper
 *    heading starts one only when the current chunk is already half full, so runs of very short
 *    subsections share a chunk. Such a chunk is filed under the section its parts have in common,
 *    and the deeper headings appear inline as bold lines, so no heading text is ever lost and no
 *    passage is filed under a subsection it does not belong to.
 *  - Tables are their own chunks (kind 'table'): a "Table: <caption or section> (rows a–b of n)"
 *    line plus a markdown table whose header row is repeated in every chunk. Rows are never split,
 *    except a single row that cannot fit maxTokens by itself (its long cells continue in "part k
 *    of m" chunks). Very wide tables are split by columns first, repeating the first column.
 *  - A trailing chunk under 60 tokens merges into the previous chunk of the same section.
 * ============================================================================================== */

const CHARS_PER_TOKEN = 4;
/**
 * Sizes used when ChunkOptions leaves them out. Exported so the per-user search settings
 * (src/settings/rag-settings.ts) take their defaults from here and cannot drift.
 */
export const CHUNK_DEFAULTS = { targetTokens: 380, maxTokens: 600, overlapTokens: 50 } as const;
/** Trailing chunks below this size merge into the previous chunk of the same section. */
const TINY_TOKENS = 60;
/** maxTokens below this cannot hold a table header plus one row; smaller values are raised to it. */
const MIN_MAX_TOKENS = 32;
const MAX_PATH_LEVELS = 3;
const MAX_HEADING_CHARS = 80;
const PATH_SEPARATOR = ' > ';
/** Share of a table chunk's hard budget that the repeated header + separator rows may take. */
const TABLE_HEADER_SHARE = 0.4;

/** The estimate used everywhere in DocsChat: about four characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function tokensForChars(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

interface Limits {
  target: number;
  max: number;
  overlap: number;
  tiny: number;
}

function wholeNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
}

function resolveLimits(opts: ChunkOptions): Limits {
  const max = Math.max(MIN_MAX_TOKENS, wholeNumber(opts.maxTokens, CHUNK_DEFAULTS.maxTokens));
  const target = Math.min(max, Math.max(8, wholeNumber(opts.targetTokens, CHUNK_DEFAULTS.targetTokens)));
  const overlap = Math.min(
    Math.floor(target / 2),
    Math.max(0, wholeNumber(opts.overlapTokens, CHUNK_DEFAULTS.overlapTokens)),
  );
  return { target, max, overlap, tiny: Math.min(TINY_TOKENS, Math.floor(target / 4)) };
}

/* ------------------------------------------------------------------------------------------------
 * Text helpers
 * ---------------------------------------------------------------------------------------------- */

/** One line: every whitespace run becomes a single space. NUL is dropped (Postgres rejects it). */
function cleanInline(text: string): string {
  return text.replaceAll('\u0000', '').replace(/\s+/g, ' ').trim();
}

/** A block of prose: keeps line breaks, trims line ends, at most one blank line in a row. */
function cleanBlock(text: string): string {
  return text
    .replaceAll('\u0000', '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function shorten(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, maxChars - 1);
  const space = head.lastIndexOf(' ');
  return `${(space > maxChars * 0.6 ? head.slice(0, space) : head).trimEnd()}…`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Last resort for text with no usable sentence boundary (a huge sentence, OCR noise, a long token):
 * cut at a line break, else at a space, else mid-word. Every part is at most `maxChars` long.
 */
function hardSplit(text: string, maxChars: number): string[] {
  const limit = Math.max(2, maxChars);
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    let cut = window.lastIndexOf('\n');
    if (cut < limit / 2) cut = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\t'), cut);
    if (cut < limit / 2) {
      cut = limit;
      if (isHighSurrogate(rest.charCodeAt(cut - 1))) cut -= 1;
    }
    const part = rest.slice(0, cut).trimEnd();
    if (part) parts.push(part);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

const SENTENCE_SEGMENTER = new Intl.Segmenter('en', { granularity: 'sentence' });
/** A segment ending like this is usually not the end of a sentence ("Dr.", "No.", "e.g.", "J."). */
const ABBREVIATION_END =
  /(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Mt|No|Nos|Art|Sec|Sect|Fig|Inc|Ltd|Co|Corp|vs|v|etc|e\.g|i\.e|cf|approx|est|Dept|Gen|Gov|Rev|Vol|pp?|para|cl|Ch|[A-Z])\.$/;
const SENTENCE_END = /[.!?…。！？।؟۔]["'’”»)\]]*$/;
/** Shorter "sentences" (numbering such as "4.2.", "(a)", "Yes.") stay attached to what follows. */
const MIN_SENTENCE_CHARS = 12;

interface Sentence {
  text: string;
  /** What separated it from the previous sentence in the source: a space or a line break. */
  sep: string;
}

/**
 * Sentences via Intl.Segmenter, minus its false boundaries: after abbreviations, after very short
 * fragments, and at line breaks that are only hard wraps (the line does not end a sentence).
 * Expects cleaned text (whitespace runs already collapsed).
 */
function splitSentences(text: string): Sentence[] {
  const out: Sentence[] = [];
  let glued: string[] = [];
  let gluedChars = 0;
  /** The last characters glued so far: enough to judge how the text ends without re-reading it. */
  let tail = '';
  let sep = ' ';
  for (const { segment } of SENTENCE_SEGMENTER.segment(text)) {
    glued.push(segment);
    gluedChars += segment.length;
    tail = (tail + segment).slice(-32);
    const end = tail.trimEnd();
    const gap = tail.slice(end.length);
    const bodyChars = gluedChars - gap.length;
    if (bodyChars <= 0) {
      glued = [];
      gluedChars = 0;
      tail = '';
      continue;
    }
    const wrapped = gap.includes('\n') && !SENTENCE_END.test(end);
    if (wrapped || bodyChars < MIN_SENTENCE_CHARS || ABBREVIATION_END.test(end.slice(-12))) continue;
    out.push({ text: glued.join('').trim(), sep });
    sep = gap.includes('\n') ? '\n' : ' ';
    glued = [];
    gluedChars = 0;
    tail = '';
  }
  const rest = glued.join('').trim();
  if (rest) out.push({ text: rest, sep });
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Pieces: the units prose is packed from (a sentence, a list item, or a lead-in line)
 * ---------------------------------------------------------------------------------------------- */

interface Heading {
  level: number;
  /** ≤ MAX_HEADING_CHARS. */
  text: string;
  page: number | null;
  /** Some chunk already shows this heading (in its section path or inline). */
  used: boolean;
}

/** Snapshot of the heading stack. Compared by reference: a new heading always makes a new trail. */
type Trail = readonly Heading[];

interface PieceMeta {
  page: number | null;
  ocr: boolean;
  trail: Trail;
}

interface Piece extends PieceMeta {
  text: string;
  /** Placed before this piece when it is not the first piece of its chunk. */
  sep: string;
  /** Repeated from the end of the previous chunk. */
  overlap: boolean;
}

/** Sentence-sized pieces for a run of prose; anything longer than maxTokens is hard-split. */
function prosePieces(text: string, firstSep: string, meta: PieceMeta, limits: Limits): Piece[] {
  const pieces: Piece[] = [];
  for (const sentence of splitSentences(text)) {
    const parts =
      estimateTokens(sentence.text) > limits.max
        ? hardSplit(sentence.text, limits.target * CHARS_PER_TOKEN)
        : [sentence.text];
    parts.forEach((part, i) => {
      pieces.push({ ...meta, text: part, sep: pieces.length === 0 ? firstSep : i > 0 ? ' ' : sentence.sep, overlap: false });
    });
  }
  return pieces;
}

function paragraphPieces(block: ParagraphBlock, trail: Trail, limits: Limits): Piece[] {
  const meta: PieceMeta = { page: block.page, ocr: block.ocr === true, trail };
  return cleanBlock(block.text)
    .split('\n\n')
    .flatMap((paragraph) => prosePieces(paragraph, '\n\n', meta, limits));
}

/** One piece per list item ("- item" / "3. item"), so lists split between items and keep their numbers. */
function listPieces(block: ListBlock, trail: Trail, limits: Limits): Piece[] {
  const meta: PieceMeta = { page: block.page, ocr: block.ocr === true, trail };
  const pieces: Piece[] = [];
  block.items.forEach((item, i) => {
    const text = cleanInline(item);
    if (!text) return;
    const line = `${block.ordered ? `${i + 1}.` : '-'} ${text}`;
    const sep = pieces.length === 0 ? '\n\n' : '\n';
    if (estimateTokens(line) <= limits.max) pieces.push({ ...meta, text: line, sep, overlap: false });
    else pieces.push(...prosePieces(line, sep, meta, limits));
  });
  return pieces;
}

function inlineHeading(text: string): string {
  return `**${text.replaceAll('*', '')}**`;
}

function commonDepth(a: Trail, b: Trail): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

interface Composed {
  /** Exact length of `content` in characters. */
  length: number;
  /** '' unless `build` was requested. */
  content: string;
  /** How many leading trail levels all pieces share (≤ MAX_PATH_LEVELS): the chunk's section. */
  depth: number;
}

/**
 * Lays out pieces as one chunk. Headings below the shared section are written inline as bold
 * lines wherever the section changes. With `build: false` only the length is computed.
 */
function compose(pieces: readonly Piece[], build: boolean): Composed {
  let depth = pieces[0]?.trail.length ?? 0;
  let previous: Trail | null = null;
  for (const piece of pieces) {
    if (previous && previous !== piece.trail) depth = Math.min(depth, commonDepth(previous, piece.trail));
    previous = piece.trail;
  }
  depth = Math.min(depth, MAX_PATH_LEVELS);

  let length = 0;
  let content = '';
  previous = null;
  for (const piece of pieces) {
    const { trail } = piece;
    const from =
      previous === null ? depth : previous === trail ? trail.length : Math.max(depth, commonDepth(previous, trail));
    let lead = '';
    for (let i = from; i < trail.length; i++) lead += `${inlineHeading(trail[i]?.text ?? '')}\n\n`;
    const sep = previous === null ? '' : lead ? '\n\n' : piece.sep;
    length += sep.length + lead.length + piece.text.length;
    if (build) content += sep + lead + piece.text;
    previous = trail;
  }
  return { length, content, depth };
}

function composedTokens(pieces: readonly Piece[]): number {
  return tokensForChars(compose(pieces, false).length);
}

/** The last whole pieces of a chunk (same subsection, ≤ overlapTokens) to repeat in the next one. */
function overlapTail(pieces: readonly Piece[], overlapTokens: number): Piece[] {
  const last = pieces.at(-1);
  if (!last || overlapTokens <= 0) return [];
  const tail: Piece[] = [];
  let chars = 0;
  for (let i = pieces.length - 1; i >= 0; i--) {
    const piece = pieces[i];
    if (!piece || piece.overlap || piece.trail !== last.trail) break;
    chars += piece.text.length + (tail[0]?.sep.length ?? 0);
    if (tokensForChars(chars) > overlapTokens) break;
    tail.unshift({ ...piece, overlap: true });
  }
  return tail;
}

/* ------------------------------------------------------------------------------------------------
 * Chunks under construction
 * ---------------------------------------------------------------------------------------------- */

interface TextChunk {
  kind: 'text';
  pieces: Piece[];
}

interface TableChunk {
  kind: 'table';
  content: string;
  sectionPath: string;
  pageStart: number | null;
  pageEnd: number | null;
  ocr: boolean;
}

type PendingChunk = TextChunk | TableChunk;

/** Packs prose pieces into chunks: size limits, overlap, and merging of tiny trailing chunks. */
class ProseAssembler {
  private buffer: Piece[] = [];
  private carry: Piece[] = [];

  constructor(
    private readonly limits: Limits,
    private readonly done: PendingChunk[],
  ) {}

  /** Tokens of new (not repeated) text waiting in the current chunk. */
  freshTokens(): number {
    const fresh = this.buffer.filter((piece) => !piece.overlap);
    return fresh.length ? composedTokens(fresh) : 0;
  }

  /**
   * Adds one block (paragraph or list). Blocks accumulate up to the target; a block that no longer
   * fits starts a new chunk, so chunk boundaries fall between blocks whenever they can. Only a
   * block that is too big for one chunk is divided, and then only between sentences / items.
   */
  addBlock(pieces: readonly Piece[]): void {
    if (pieces.length === 0) return;
    const { target, tiny } = this.limits;
    if (this.buffer.length > 0) {
      const overflows = composedTokens([...this.buffer, ...pieces]) > target;
      if (overflows && this.freshTokens() >= tiny) this.flush(true);
    }
    for (const piece of pieces) this.addPiece(piece);
  }

  /** Closes the current chunk. `continues`: more text of the same section follows (keep an overlap). */
  flush(continues: boolean): void {
    const pieces = this.buffer;
    this.buffer = [];
    this.carry = [];
    if (pieces.length === 0) return;
    const kept = this.mergeIntoPrevious(pieces) ?? pieces;
    if (kept === pieces) this.done.push({ kind: 'text', pieces });
    if (continues) this.carry = overlapTail(kept, this.limits.overlap);
  }

  private addPiece(piece: Piece): void {
    const { target, max, tiny } = this.limits;
    if (this.buffer.length > 0) {
      this.buffer.push(piece);
      const size = composedTokens(this.buffer);
      this.buffer.pop();
      // A nearly empty chunk may run past the target (never past the hard maximum) instead of
      // being closed as a fragment.
      if (size > max || (size > target && this.freshTokens() >= tiny)) this.flush(true);
    }
    if (this.buffer.length === 0 && this.carry.length > 0) {
      const sameSection = this.carry[0]?.trail === piece.trail;
      if (sameSection && composedTokens([...this.carry, piece]) <= max) this.buffer = this.carry;
      this.carry = [];
    }
    this.buffer.push(piece);
  }

  /** A tiny chunk that directly continues the previous chunk's subsection joins it (if it fits). */
  private mergeIntoPrevious(pieces: readonly Piece[]): Piece[] | null {
    const fresh = pieces.filter((piece) => !piece.overlap);
    const previous = this.done.at(-1);
    if (fresh.length === 0 || previous?.kind !== 'text') return null;
    if (composedTokens(fresh) >= this.limits.tiny) return null;
    if (previous.pieces.at(-1)?.trail !== fresh[0]?.trail) return null;
    const merged = [...previous.pieces, ...fresh];
    if (composedTokens(merged) > this.limits.max) return null;
    previous.pieces = merged;
    return merged;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Tables
 * ---------------------------------------------------------------------------------------------- */

function cleanCell(cell: string): string {
  return cleanInline(cell);
}

/** Backslashes and pipes would otherwise end or merge cells. Line breaks are already spaces. */
function escapeCell(cell: string): string {
  return cell.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function renderRow(cells: readonly string[]): string {
  return `| ${cells.map((cell) => escapeCell(cleanCell(cell))).join(' | ')} |`;
}

/**
 * GitHub-flavoured markdown table. Cells are padded to the widest row; pipes and backslashes are
 * escaped and line breaks inside cells become spaces. Without a header the columns are named
 * "Column 1…n" (markdown tables need a header row). Returns '' for a table with no columns.
 */
export function renderMarkdownTable(header: string[] | null, rows: string[][]): string {
  let width = header?.length ?? 0;
  for (const row of rows) width = Math.max(width, row.length);
  if (width === 0) return '';
  const fit = (cells: readonly string[]): string[] => Array.from({ length: width }, (_, i) => cells[i] ?? '');
  const head = header ? fit(header) : Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
  const lines = [renderRow(head), `| ${head.map(() => '---').join(' | ')} |`];
  for (const row of rows) lines.push(renderRow(fit(row)));
  return lines.join('\n');
}

/** Longest prefix of `text` whose escaped form fits `budget` chars, cut at a space when possible. */
function takeWithin(text: string, budget: number): string {
  let cost = 0;
  let lastSpace = -1;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const step = code === 0x5c || code === 0x7c ? 2 : 1; // backslash and pipe are escaped
    if (cost + step > budget) {
      let cut = lastSpace > i / 2 ? lastSpace : i;
      if (cut > 0 && isHighSurrogate(text.charCodeAt(cut - 1))) cut -= 1;
      return text.slice(0, Math.max(1, cut));
    }
    if (code === 0x20) lastSpace = i;
    cost += step;
  }
  return text;
}

/**
 * Splits one row that cannot fit a chunk into several rows that can. Short cells (usually the ones
 * that identify the row) are repeated on every part; long cells continue from part to part.
 */
function splitRow(cells: readonly string[], room: number): string[][] {
  const textRoom = Math.max(16, room - (3 * cells.length + 1));
  const escapedLength = (cell: string): number => escapeCell(cell).length;
  const shortCell = Math.min(40, Math.floor(textRoom / 4));
  let repeat = cells.map((cell) => escapedLength(cell) <= shortCell);
  let repeated = cells.reduce((sum, cell, i) => (repeat[i] ? sum + escapedLength(cell) : sum), 0);
  if (repeated > textRoom / 2 || repeat.every(Boolean)) {
    repeat = cells.map(() => false);
    repeated = 0;
  }
  const rest = cells.map((cell, i) => (repeat[i] ? '' : cell));
  const parts: string[][] = [];
  while (rest.some((text) => text.length > 0)) {
    let left = textRoom - repeated;
    parts.push(
      cells.map((cell, i) => {
        if (repeat[i]) return cell;
        const remaining = rest[i] ?? '';
        if (!remaining || left <= 0) return '';
        const taken = takeWithin(remaining, left);
        rest[i] = remaining.slice(taken.length).trimStart();
        left -= escapedLength(taken);
        return taken.trimEnd();
      }),
    );
  }
  return parts;
}

/**
 * Column sets for a table whose header alone would crowd out the rows: each set's header +
 * separator rows fit `budget` chars. The first column repeats in every set when it is narrow.
 */
function columnGroups(head: readonly string[], budget: number): number[][] {
  const cost = (i: number): number => escapeCell(head[i] ?? '').length + 9; // "| h " + "| --- "
  const all = head.map((_, i) => i);
  if (all.reduce((sum, i) => sum + cost(i), 4) <= budget || all.length <= 2) return [all];
  const keyed = cost(0) <= budget / 4;
  const base = keyed ? [0] : [];
  const baseCost = 4 + (keyed ? cost(0) : 0);
  const groups: number[][] = [];
  let current = [...base];
  let used = baseCost;
  for (const i of keyed ? all.slice(1) : all) {
    if (current.length > base.length && used + cost(i) > budget) {
      groups.push(current);
      current = [...base];
      used = baseCost;
    }
    current.push(i);
    used += cost(i);
  }
  if (current.length > base.length) groups.push(current);
  return groups;
}

interface RowEntry {
  cells: string[];
  /** Characters this row adds to the chunk (its line plus the line break). */
  cost: number;
  /** 1-based row number within the table body. */
  row: number;
  /** 0 for a whole row, else the 1-based part number of a split row. */
  part: number;
  parts: number;
}

function rowsNote(entries: readonly RowEntry[], total: number): string {
  const first = entries[0];
  const last = entries.at(-1);
  if (!first || !last) return 'no rows';
  if (first.part > 0) return `row ${first.row} of ${total}, part ${first.part} of ${first.parts}`;
  if (first.row === last.row) return `row ${first.row} of ${total}`;
  return `rows ${first.row}–${last.row} of ${total}`;
}

function tableChunks(block: TableBlock, trail: Trail, limits: Limits): TableChunk[] {
  let width = block.header?.length ?? 0;
  for (const row of block.rows) width = Math.max(width, row.length);
  if (width === 0) return [];
  const fit = (cells: readonly string[]): string[] => Array.from({ length: width }, (_, i) => cleanCell(cells[i] ?? ''));

  const maxChars = limits.max * CHARS_PER_TOKEN;
  const headerBudget = Math.floor(maxChars * TABLE_HEADER_SHARE);
  let header = block.header ? fit(block.header) : null;
  if (header?.every((cell) => cell === '')) header = null;
  let rows = block.rows.map(fit).filter((row) => row.some((cell) => cell !== ''));
  // A header too long to repeat on every chunk is kept as an ordinary first row (nothing is dropped).
  if (header?.some((cell) => escapeCell(cell).length + 9 > headerBudget / 2)) {
    rows = [header, ...rows];
    header = null;
  }
  if (!header && rows.length === 0) return [];
  const head = header ?? Array.from({ length: width }, (_, i) => `Column ${i + 1}`);

  const name = shorten(
    cleanInline(block.caption ?? '') || (trail.at(-1)?.text ?? ''),
    Math.min(MAX_HEADING_CHARS, Math.max(12, Math.floor(maxChars / 5))),
  );
  const pageStart = block.page;
  const pageEnd = block.pageEnd ?? block.page;
  const base = {
    kind: 'table' as const,
    sectionPath: trail.slice(0, MAX_PATH_LEVELS).map((heading) => heading.text).join(PATH_SEPARATOR),
    pageStart: pageStart !== null && pageEnd !== null ? Math.min(pageStart, pageEnd) : (pageStart ?? pageEnd),
    pageEnd: pageStart !== null && pageEnd !== null ? Math.max(pageStart, pageEnd) : (pageEnd ?? pageStart),
    ocr: block.ocr === true,
  };

  const groups = columnGroups(head, headerBudget);
  const total = rows.length;
  const out: TableChunk[] = [];
  for (const columns of groups) {
    const pick = (cells: readonly string[]): string[] => columns.map((i) => cells[i] ?? '');
    const groupHead = pick(head);
    const own = groups.length > 1 && columns.length > 1 && columns[0] === 0 && columns[1] !== 1 ? columns.slice(1) : columns;
    const columnsNote =
      groups.length > 1 ? `columns ${(own[0] ?? 0) + 1}–${(own.at(-1) ?? 0) + 1} of ${width}; ` : '';
    const label = (note: string): string => `${name ? `Table: ${name}` : 'Table'} (${columnsNote}${note})`;
    const emit = (entries: readonly RowEntry[]): void => {
      const table = renderMarkdownTable(groupHead, entries.map((entry) => entry.cells));
      out.push({ ...base, content: `${label(rowsNote(entries, total))}\n\n${table}` });
    };
    if (total === 0) {
      emit([]);
      continue;
    }

    // Everything a chunk carries besides its rows: label line, blank line, header and separator rows.
    const overhead =
      label(`rows ${total}–${total} of ${total}`).length + 2 + renderMarkdownTable(groupHead, []).length;
    const hardRoom = maxChars - overhead;
    const targetRoom = limits.target * CHARS_PER_TOKEN - overhead;
    const room = targetRoom >= maxChars / 4 ? targetRoom : hardRoom;

    const entries: RowEntry[] = [];
    rows.forEach((cells, i) => {
      const picked = pick(cells);
      const cost = renderRow(picked).length + 1;
      if (cost <= hardRoom) {
        entries.push({ cells: picked, cost, row: i + 1, part: 0, parts: 0 });
        return;
      }
      // "part k of m" makes the label a little longer than the one measured above.
      const parts = splitRow(picked, Math.min(room, hardRoom) - 24);
      parts.forEach((part, k) => {
        entries.push({ cells: part, cost: renderRow(part).length + 1, row: i + 1, part: k + 1, parts: parts.length });
      });
    });

    const packed: RowEntry[][] = [];
    let current: RowEntry[] = [];
    let used = 0;
    for (const entry of entries) {
      const alone = entry.part > 0 || (current[0]?.part ?? 0) > 0;
      if (current.length > 0 && (alone || used + entry.cost > room)) {
        packed.push(current);
        current = [];
        used = 0;
      }
      current.push(entry);
      used += entry.cost;
    }
    if (current.length > 0) packed.push(current);

    // A few leftover rows join the previous chunk of the table when they fit under the hard maximum.
    const lastRows = packed.at(-1);
    const previousRows = packed.at(-2);
    if (lastRows && previousRows && lastRows[0]?.part === 0 && previousRows[0]?.part === 0) {
      const cost = (list: readonly RowEntry[]): number => list.reduce((sum, entry) => sum + entry.cost, 0);
      if (tokensForChars(cost(lastRows)) < limits.tiny && cost(previousRows) + cost(lastRows) <= hardRoom) {
        previousRows.push(...lastRows);
        packed.pop();
      }
    }
    for (const group of packed) emit(group);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Document walk
 * ---------------------------------------------------------------------------------------------- */

/** The two shallowest heading levels the document actually uses: these always start a new chunk. */
function majorHeadingLevels(doc: ParsedDocument): Set<number> {
  const levels = new Set<number>();
  for (const block of doc.blocks) {
    if (block.type === 'heading' && cleanInline(block.text)) levels.add(headingLevel(block));
  }
  return new Set([...levels].sort((a, b) => a - b).slice(0, 2));
}

function headingLevel(block: HeadingBlock): number {
  return Number.isFinite(block.level) ? Math.max(1, Math.floor(block.level)) : 1;
}

function buildEmbedText(docTitle: string, sectionPath: string, content: string): string {
  return `Document: ${docTitle}\nSection: ${sectionPath}\n\n${content}`;
}

type DraftBody = Pick<ChunkDraft, 'kind' | 'sectionPath' | 'pageStart' | 'pageEnd' | 'content' | 'flags'>;

function finishChunk(chunk: PendingChunk): DraftBody {
  if (chunk.kind === 'table') {
    const { kind, sectionPath, pageStart, pageEnd, content, ocr } = chunk;
    return { kind, sectionPath, pageStart, pageEnd, content, flags: ocr ? { ocr: true } : {} };
  }
  const { content, depth } = compose(chunk.pieces, true);
  let pageStart: number | null = null;
  let pageEnd: number | null = null;
  let ocr = false;
  for (const piece of chunk.pieces) {
    ocr ||= piece.ocr;
    if (piece.page === null) continue;
    pageStart = pageStart === null ? piece.page : Math.min(pageStart, piece.page);
    pageEnd = pageEnd === null ? piece.page : Math.max(pageEnd, piece.page);
  }
  const trail = chunk.pieces[0]?.trail ?? [];
  const sectionPath = trail.slice(0, depth).map((heading) => heading.text).join(PATH_SEPARATOR);
  return { kind: 'text', sectionPath, pageStart, pageEnd, content, flags: ocr ? { ocr: true } : {} };
}

/**
 * Splits a parsed document into retrieval chunks. Pure and deterministic.
 * `maxTokens` is a hard limit for every chunk's `tokenCount` (values below 32 are raised to 32).
 */
export function chunkDocument(doc: ParsedDocument, opts: ChunkOptions): ChunkDraft[] {
  const limits = resolveLimits(opts);
  const majorLevels = majorHeadingLevels(doc);
  const done: PendingChunk[] = [];
  const prose = new ProseAssembler(limits, done);
  const stack: Heading[] = [];
  let trail: Trail = [];
  /** Heading text no chunk shows yet: headings without any content of their own, over-long headings. */
  let leads: Array<{ text: string; page: number | null }> = [];

  const leadPieces = (at: Trail): Piece[] =>
    leads.flatMap((lead) => prosePieces(lead.text, '\n\n', { page: lead.page, ocr: false, trail: at }, limits));
  const markUsed = (): void => {
    for (const heading of stack) heading.used = true;
  };
  /** Pending lead-in lines become a chunk of their own (no section: they sit between sections). */
  const flushLeads = (): void => {
    if (leads.length === 0) return;
    prose.flush(false);
    prose.addBlock(leadPieces([]));
    prose.flush(false);
    leads = [];
  };
  const addProse = (pieces: Piece[]): void => {
    if (pieces.length === 0) return;
    markUsed();
    if (leads.length > 0) {
      // A few stray heading lines open the next passage; a long run (e.g. a contents page) stands alone.
      const lead = leadPieces(trail);
      if (composedTokens(lead) >= limits.tiny) {
        flushLeads();
      } else {
        leads = [];
        pieces = [...lead, ...pieces];
      }
    }
    prose.addBlock(pieces);
  };

  for (const block of doc.blocks) {
    switch (block.type) {
      case 'heading': {
        const text = cleanInline(block.text);
        if (!text) break;
        const level = headingLevel(block);
        const closed: Heading[] = [];
        while (stack.length > 0 && (stack.at(-1)?.level ?? 0) >= level) {
          const heading = stack.pop();
          if (heading && !heading.used) closed.unshift(heading);
        }
        for (const heading of closed) leads.push({ text: inlineHeading(heading.text), page: heading.page });
        if (majorLevels.has(level) || prose.freshTokens() >= limits.target / 2) prose.flush(false);
        const heading: Heading = { level, text: shorten(text, MAX_HEADING_CHARS), page: block.page, used: false };
        if (text.length > MAX_HEADING_CHARS) {
          // The section path only holds the shortened heading: keep the full text as content.
          leads.push({ text, page: block.page });
          heading.used = true;
        }
        stack.push(heading);
        trail = [...stack];
        break;
      }
      case 'paragraph':
        addProse(paragraphPieces(block, trail, limits));
        break;
      case 'list':
        addProse(listPieces(block, trail, limits));
        break;
      case 'table': {
        const chunks = tableChunks(block, trail, limits);
        if (chunks.length === 0) break;
        // A table chunk shows its first three heading levels and, without a caption, the last heading
        // as its name. Deeper headings that no chunk shows yet go in front of it as lead-in lines.
        const named = cleanInline(block.caption ?? '') ? null : stack.at(-1);
        for (const heading of stack.slice(MAX_PATH_LEVELS)) {
          if (!heading.used && heading !== named) leads.push({ text: inlineHeading(heading.text), page: heading.page });
        }
        markUsed();
        flushLeads();
        prose.flush(false);
        done.push(...chunks);
        break;
      }
    }
  }
  for (const heading of stack) {
    if (!heading.used) leads.push({ text: inlineHeading(heading.text), page: heading.page });
  }
  flushLeads();
  prose.flush(false);

  const maxChars = limits.max * CHARS_PER_TOKEN;
  const drafts: ChunkDraft[] = [];
  for (const chunk of done) {
    const body = finishChunk(chunk);
    // Safety net: nothing may exceed the hard maximum, whatever the input looked like.
    const contents = body.content.length > maxChars ? hardSplit(body.content, maxChars) : [body.content];
    for (const content of contents) {
      if (!content.trim()) continue;
      drafts.push({
        ...body,
        index: drafts.length,
        content,
        embedText: buildEmbedText(opts.docTitle, body.sectionPath, content),
        tokenCount: estimateTokens(content),
      });
    }
  }
  return drafts;
}
