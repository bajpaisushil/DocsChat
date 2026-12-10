/**
 * Citation markers in model output: `[1]`, `[1, 2]`, `[1][2]`, `[1-3]`, `[source 2]`.
 * Only 1–2 digit numbers count, so bracketed years such as `[2020]` are never treated as markers.
 */

const SOURCE_WORD = String.raw`(?:(?:sources?|src|ref)\.?\s*)?`;
const SEPARATOR = String.raw`\s*(?:,|;|-|–|and|&)\s*`;
const MARKER_GROUP_SOURCE = String.raw`\[\s*${SOURCE_WORD}\d{1,2}(?:${SEPARATOR}${SOURCE_WORD}\d{1,2})*\s*\]`;

/**
 * Some open models (the gpt-oss family) write citations in the bracket style they were trained on,
 * `【1】` or `【1†L4-L9】`, whatever the prompt says. Turn those into plain `[1]` so they are parsed,
 * verified and rendered like any other marker. Safe on stream deltas: it maps single characters.
 */
export function normalizeMarkerBrackets(text: string): string {
  return text.includes('【') || text.includes('】') ? text.replace(/【/g, '[').replace(/】/g, ']') : text;
}

/** Final-text clean-up for the same habit: drops the `†…` position suffix inside a marker. */
export function normalizeMarkers(text: string): string {
  return normalizeMarkerBrackets(text).replace(/\[\s*(\d{1,2})\s*†[^\]\n]{0,40}\]/g, '[$1]');
}

/** A fresh global regex for marker groups (global regexes are stateful; never share one). */
export function markerGroupRegex(): RegExp {
  return new RegExp(MARKER_GROUP_SOURCE, 'gi');
}

export interface MarkerGroup {
  start: number;
  end: number;
  /** Distinct numbers in the order written (ranges expanded). */
  numbers: number[];
}

function parseGroupNumbers(group: string): number[] {
  const tokens = group.match(/\d{1,2}|[-–]/g) ?? [];
  const numbers: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (token === '-' || token === '–') {
      const from = numbers.at(-1);
      const next = tokens[i + 1];
      if (from !== undefined && next !== undefined && /\d/.test(next)) {
        const to = Number(next);
        if (to > from && to - from <= 9) {
          for (let n = from + 1; n <= to; n++) numbers.push(n);
          i++;
        }
      }
      continue;
    }
    numbers.push(Number(token));
  }
  return [...new Set(numbers)];
}

export function findMarkerGroups(text: string): MarkerGroup[] {
  const groups: MarkerGroup[] = [];
  for (const m of text.matchAll(markerGroupRegex())) {
    groups.push({ start: m.index, end: m.index + m[0].length, numbers: parseGroupNumbers(m[0]) });
  }
  return groups;
}

/**
 * Rebuilds `text`, replacing every marker group with `replace(group)`. When a group is removed
 * (replacement ''), the whitespace it leaves behind is tidied: "30 days [9]." → "30 days.".
 */
export function rewriteMarkers(text: string, replace: (group: MarkerGroup) => string): string {
  let out = '';
  let last = 0;
  for (const group of findMarkerGroups(text)) {
    let before = text.slice(last, group.start);
    const replacement = replace(group);
    let end = group.end;
    if (replacement === '') {
      const next = text.charAt(end);
      if (isAtLineStart(out, before)) {
        // At the start of a line: drop the space after the marker instead.
        before = before.replace(/[ \t]+$/, '');
        while (text.charAt(end) === ' ' || text.charAt(end) === '\t') end++;
      } else if (next === '' || /[\s.,;:!?)\]]/.test(next)) {
        before = before.replace(/[ \t]+$/, '');
      }
    }
    out += before + replacement;
    last = end;
  }
  return out + text.slice(last);
}

function isAtLineStart(out: string, before: string): boolean {
  const combined = before.includes('\n') ? before : out.slice(out.lastIndexOf('\n') + 1) + before;
  return /^[ \t]*$/.test(combined.slice(combined.lastIndexOf('\n') + 1));
}

/** Removes all citation markers (e.g. from previous answers shown as conversation history). */
export function stripMarkers(text: string): string {
  return rewriteMarkers(text, () => '');
}
