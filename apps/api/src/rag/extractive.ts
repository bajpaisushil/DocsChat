import type { Reranker } from '../ml/types.js';
import { countLetterWords, splitSentences, wordOverlap } from './text.js';
import type { SourcePassage } from './types.js';

/* ================================================================================================
 * Extractive "passages only" answer (spec §7): used when no AI model is reachable. Quotes the 1–2
 * most relevant sentences (or table rows) of the top 3 passages, each ending with its citation.
 * Nothing is generated, so nothing can be made up.
 * ============================================================================================== */

export const EXTRACTIVE_HEADER =
  "**I couldn't reach an AI model just now, so here are the most relevant passages from your documents:**";

const MAX_PASSAGES = 3;
const MAX_UNITS = 2;
const MAX_UNIT_CHARS = 600;

interface Candidate {
  /** Text used for scoring. */
  text: string;
  /** Markdown lines to quote. */
  quote: string;
  index: number;
}

/** Bracketed numbers in quoted text must not look like citation markers. */
function neutraliseMarkers(text: string): string {
  return text.replace(/\[(\d{1,3})\]/g, '\\[$1\\]');
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_UNIT_CHARS ? `${flat.slice(0, MAX_UNIT_CHARS - 1).trimEnd()}…` : flat;
}

function splitCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** Rows of a markdown table chunk as "Header: value; Header: value" lines. */
function tableCandidates(content: string): Candidate[] {
  const lines = content.split('\n').filter((l) => l.trim());
  const tableLines = lines.filter((l) => l.trim().startsWith('|'));
  if (tableLines.length < 2) return [];
  let header: string[] | null = null;
  const rows: string[][] = [];
  for (let i = 0; i < tableLines.length; i++) {
    const line = tableLines[i] as string;
    if (TABLE_SEPARATOR_RE.test(line)) continue;
    const cells = splitCells(line);
    const next = tableLines[i + 1];
    if (header === null && rows.length === 0 && next !== undefined && TABLE_SEPARATOR_RE.test(next)) header = cells;
    else rows.push(cells);
  }
  const head = header;
  return rows.map((cells, index) => {
    const text = cells
      .map((cell, i) => {
        const name = head?.[i];
        return name && cell ? `${name}: ${cell}` : cell;
      })
      .filter(Boolean)
      .join('; ');
    return { text, quote: clip(text), index };
  });
}

function proseCandidates(content: string): Candidate[] {
  const out: Candidate[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim() || line.trim().startsWith('|')) continue;
    const body = line.replace(/^\s*(?:#{1,6}|[-*+•]|\d{1,3}[.)])\s+/, '');
    for (const sentence of splitSentences(body)) {
      const text = sentence.trim();
      if (countLetterWords(text) < 3) continue;
      out.push({ text, quote: clip(text), index: out.length });
    }
  }
  return out;
}

async function scoreCandidates(
  question: string,
  candidates: Candidate[],
  reranker: Reranker | null,
): Promise<{ scores: number[]; byReranker: boolean }> {
  if (reranker) {
    try {
      const scores = await reranker.score(
        question,
        candidates.map((c) => c.text),
      );
      if (scores.length === candidates.length && scores.every((s) => Number.isFinite(s))) {
        return { scores, byReranker: true };
      }
    } catch {
      // fall back to word overlap
    }
  }
  return { scores: candidates.map((c) => wordOverlap(question, c.text)), byReranker: false };
}

/** The best unit, plus the runner-up when it is nearly as relevant; quoted in document order. */
async function pickUnits(question: string, candidates: Candidate[], reranker: Reranker | null): Promise<Candidate[]> {
  if (candidates.length <= 1) return candidates;
  const { scores, byReranker } = await scoreCandidates(question, candidates, reranker);
  const ranked = candidates
    .map((candidate, i) => ({ candidate, score: scores[i] ?? -Infinity }))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best) return [];
  const picked = [best.candidate];
  const second = ranked[1];
  if (second && MAX_UNITS > 1) {
    const closeEnough = byReranker ? second.score >= best.score - 3 : second.score > 0 && second.score >= best.score * 0.5;
    if (closeEnough) picked.push(second.candidate);
  }
  return picked.sort((a, b) => a.index - b.index);
}

function quoteBlock(units: Candidate[], kind: SourcePassage['kind'], marker: number): string {
  const lines = units.map((u) => neutraliseMarkers(u.quote));
  if (kind === 'table') {
    return lines.map((line, i) => `> - ${line}${i === lines.length - 1 ? ` [${marker}]` : ''}`).join('\n');
  }
  // Adjacent sentences read as one quote; others are separated by an ellipsis.
  const ordered = units.map((u, i) => (i > 0 && u.index !== (units[i - 1]?.index ?? -2) + 1 ? `… ${lines[i]}` : lines[i]));
  return `> ${ordered.join(' ')} [${marker}]`;
}

/**
 * Passages-only answer: the 1–2 most relevant sentences of each of the top 3 passages (scored with
 * the cross-encoder, or word overlap without one), as blockquotes ending with their citation.
 * Citations are renumbered 1..n in order of appearance.
 */
export async function extractiveAnswer(
  question: string,
  sources: SourcePassage[],
  deps: { reranker: Reranker | null },
): Promise<{ content: string; citations: SourcePassage[] }> {
  const blocks: string[] = [];
  const citations: SourcePassage[] = [];
  for (const source of sources.slice(0, MAX_PASSAGES)) {
    let candidates = source.kind === 'table' ? tableCandidates(source.content) : [];
    const kind: SourcePassage['kind'] = candidates.length ? 'table' : 'text';
    if (!candidates.length) candidates = proseCandidates(source.content);
    if (!candidates.length && source.content.trim()) {
      candidates = [{ text: source.content, quote: clip(source.content), index: 0 }];
    }
    const units = await pickUnits(question, candidates, deps.reranker);
    if (!units.length) continue;
    const marker = citations.length + 1;
    citations.push({ ...source, marker });
    blocks.push(quoteBlock(units, kind, marker));
  }
  if (!blocks.length) {
    return {
      content: "**I couldn't reach an AI model just now, and there were no passages to show.**",
      citations: [],
    };
  }
  return { content: [EXTRACTIVE_HEADER, ...blocks].join('\n\n'), citations };
}
