import type { Line, Segment, TextRun } from './types.js';

/* ------------------------------------------------------------------------------------------------
 * Text items -> runs (normalised, rotation-corrected) -> lines -> segments.
 * Pure functions; the PDF parser feeds them pdfjs text items.
 * ---------------------------------------------------------------------------------------------- */

/** The subset of a pdfjs TextItem we use. */
export interface RawTextItem {
  str: string;
  /** Text-space -> user-space matrix [a, b, c, d, e, f]. */
  transform: readonly number[];
  /** Advance width in user space. */
  width: number;
  fontName: string;
}

/** The subset of a pdfjs PageViewport we use (scale 1 recommended). */
export interface ViewportLike {
  /** User space -> viewport (top-left origin, y down) matrix; includes the page /Rotate. */
  transform: readonly number[];
  width: number;
  height: number;
  scale: number;
}

type Matrix = [number, number, number, number, number, number];

/** m1 x m2, same convention as pdfjs `Util.transform`. */
export function multiplyMatrix(m1: readonly number[], m2: readonly number[]): Matrix {
  const [a1 = 1, b1 = 0, c1 = 0, d1 = 1, e1 = 0, f1 = 0] = m1;
  const [a2 = 1, b2 = 0, c2 = 0, d2 = 1, e2 = 0, f2 = 0] = m2;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

/** Rotates (x, y) by -quarter*90° in a y-down space, so text written at quarter*90° becomes horizontal. */
function unrotate(x: number, y: number, quarter: number): [number, number] {
  switch (quarter) {
    case 1:
      return [y, -x];
    case 2:
      return [-x, -y];
    case 3:
      return [-y, x];
    default:
      return [x, y];
  }
}

const QUARTER = Math.PI / 2;
/** Items more than ~11° off the page's dominant text direction (watermarks, rotated labels) are dropped. */
const MAX_SKEW = 0.2;

export interface RunsResult {
  runs: TextRun[];
  /** Page size in the normalised (text-upright) frame. */
  width: number;
  height: number;
  /** Characters dropped because their text direction differs from the page's dominant direction. */
  skippedChars: number;
}

/**
 * Converts text items to runs in a frame where the page's dominant text direction is left-to-right
 * and y grows downwards. Handles page /Rotate (via the viewport transform) as well as content that
 * is itself drawn rotated (e.g. landscape tables on portrait pages).
 */
export function itemsToRuns(items: readonly RawTextItem[], viewport: ViewportLike): RunsResult {
  interface Placed {
    item: RawTextItem;
    m: Matrix;
    quarter: number;
    skewed: boolean;
    chars: number;
  }
  const placed: Placed[] = [];
  const charsByQuarter = [0, 0, 0, 0];
  for (const item of items) {
    const chars = item.str.replace(/\s+/g, '').length;
    if (chars === 0) continue; // pdfjs emits whitespace-only items for gaps and EOL markers
    const m = multiplyMatrix(viewport.transform, item.transform);
    const angle = Math.atan2(m[1], m[0]);
    const q = Math.round(angle / QUARTER);
    const quarter = ((q % 4) + 4) % 4;
    const skewed = Math.abs(angle - q * QUARTER) > MAX_SKEW;
    if (!skewed) charsByQuarter[quarter] = (charsByQuarter[quarter] ?? 0) + chars;
    placed.push({ item, m, quarter, skewed, chars });
  }

  let dominant = 0;
  for (let q = 1; q < 4; q++) if ((charsByQuarter[q] ?? 0) > (charsByQuarter[dominant] ?? 0)) dominant = q;

  // Shift so the rotated page box starts at (0, 0).
  const corners = [
    unrotate(0, 0, dominant),
    unrotate(viewport.width, 0, dominant),
    unrotate(0, viewport.height, dominant),
    unrotate(viewport.width, viewport.height, dominant),
  ];
  const minX = Math.min(...corners.map((c) => c[0]));
  const minY = Math.min(...corners.map((c) => c[1]));
  const odd = dominant % 2 === 1;

  const runs: TextRun[] = [];
  let skippedChars = 0;
  for (const p of placed) {
    if (p.skewed || p.quarter !== dominant) {
      skippedChars += p.chars;
      continue;
    }
    const [x, y] = unrotate(p.m[4], p.m[5], dominant);
    const size = Math.hypot(p.m[2], p.m[3]) || Math.hypot(p.m[0], p.m[1]);
    if (!(size > 0) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    runs.push({
      text: p.item.str,
      x: x - minX,
      y: y - minY,
      width: Math.abs(p.item.width) * viewport.scale,
      size,
      font: p.item.fontName,
    });
  }
  return {
    runs,
    width: odd ? viewport.height : viewport.width,
    height: odd ? viewport.width : viewport.height,
    skippedChars,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Lines and segments
 * ---------------------------------------------------------------------------------------------- */

/** A horizontal gap wider than this many ems splits a line into separate segments (columns / cells). */
export const SEGMENT_GAP_EM = 0.9;
/** A gap wider than this many ems between two runs of one segment gets a space. */
const SPACE_GAP_EM = 0.15;
/** Baselines closer than this many ems belong to the same line. */
const SAME_LINE_EM = 0.35;

/** The widest tab stop, in ems, between a lone list marker and the text it belongs to. */
const MARKER_TAB_EM = 6;

/** A list marker or heading number standing alone (often followed by a tab stop). */
const LONE_MARKER_RE = /^(?:[•●▪◦‣∙·○■□➢►✓✔*–—-]|\(?\d{1,3}[.)]|\d{1,3}(?:\.\d{1,3})+\.?|\(?[a-zA-Z][.)]|\(?[ivxlcdm]{1,6}[.)]|§+\s*\d+(?:\.\d+)*)$/;

function dominantBy<T>(entries: readonly T[], key: (e: T) => string | number, weight: (e: T) => number): string | number {
  const totals = new Map<string | number, number>();
  for (const e of entries) {
    const k = key(e);
    totals.set(k, (totals.get(k) ?? 0) + weight(e));
  }
  let best: string | number = '';
  let bestWeight = -1;
  for (const [k, w] of totals) {
    if (w > bestWeight) {
      best = k;
      bestWeight = w;
    }
  }
  return best;
}

const charCount = (s: string) => s.replace(/\s+/g, '').length;

function weightedMedianY(runs: readonly TextRun[]): number {
  const sorted = [...runs].sort((a, b) => a.y - b.y);
  const total = sorted.reduce((s, r) => s + Math.max(1, charCount(r.text)), 0);
  let acc = 0;
  for (const r of sorted) {
    acc += Math.max(1, charCount(r.text));
    if (acc * 2 >= total) return r.y;
  }
  return sorted[0]?.y ?? 0;
}

/** Collapses dot leaders ("Introduction ........ 3") and runs of whitespace. */
export function cleanText(text: string): string {
  return text
    .replace(/\u00ad/g, '') // soft hyphen
    .replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000]/g, ' ')
    .replace(/(?:\s*[.·…]){4,}\s*/g, ' … ')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeSegment(runs: readonly TextRun[]): Segment {
  let text = '';
  let prev: TextRun | null = null;
  for (const r of runs) {
    if (prev) {
      const gap = r.x - (prev.x + prev.width);
      const em = Math.min(prev.size, r.size);
      if (gap > SPACE_GAP_EM * em && !/\s$/.test(text) && !/^\s/.test(r.text)) text += ' ';
    }
    text += r.text;
    prev = r;
  }
  const first = runs[0];
  const x0 = first ? first.x : 0;
  const x1 = Math.max(...runs.map((r) => r.x + r.width));
  return {
    text: cleanText(text),
    x0,
    x1,
    y: weightedMedianY(runs),
    size: Number(dominantBy(runs, (r) => Math.round(r.size * 2) / 2, (r) => charCount(r.text))),
    font: String(dominantBy(runs, (r) => r.font, (r) => charCount(r.text))),
  };
}

/** Builds a Line from segments (left to right). */
export function makeLine(segments: Segment[]): Line {
  const sorted = [...segments].sort((a, b) => a.x0 - b.x0);
  const weights = (s: Segment) => Math.max(1, charCount(s.text));
  const ys = [...sorted].sort((a, b) => a.y - b.y);
  const total = ys.reduce((s, seg) => s + weights(seg), 0);
  let acc = 0;
  let y = ys[0]?.y ?? 0;
  for (const seg of ys) {
    acc += weights(seg);
    if (acc * 2 >= total) {
      y = seg.y;
      break;
    }
  }
  return {
    y,
    x0: Math.min(...sorted.map((s) => s.x0)),
    x1: Math.max(...sorted.map((s) => s.x1)),
    size: Number(dominantBy(sorted, (s) => s.size, weights)),
    font: String(dominantBy(sorted, (s) => s.font, weights)),
    segments: sorted,
    text: sorted.map((s) => s.text).join(' '),
  };
}

function mergeSegments(a: Segment, b: Segment): Segment {
  const wa = Math.max(1, charCount(a.text));
  const wb = Math.max(1, charCount(b.text));
  return {
    text: `${a.text} ${b.text}`,
    x0: Math.min(a.x0, b.x0),
    x1: Math.max(a.x1, b.x1),
    y: wb >= wa ? b.y : a.y,
    size: wb >= wa ? b.size : a.size,
    font: wb >= wa ? b.font : a.font,
  };
}

/** Splits x-sorted runs of one line into segments at large gaps. */
export function splitSegments(runs: readonly TextRun[]): Segment[] {
  const groups: TextRun[][] = [];
  let current: TextRun[] = [];
  let right = -Infinity;
  for (const r of runs) {
    const prev = current[current.length - 1];
    if (prev) {
      const gap = r.x - right;
      const em = Math.min(prev.size, r.size);
      if (gap > SEGMENT_GAP_EM * em) {
        groups.push(current);
        current = [];
        right = -Infinity;
      }
    }
    current.push(r);
    right = Math.max(right, r.x + r.width);
  }
  if (current.length) groups.push(current);
  const segments = groups.map(makeSegment).filter((s) => s.text.length > 0);
  // A lone list marker / heading number followed by a tab stop belongs to the text after it. Only
  // across a tab stop, though: on a multi-column page the next text on the same baseline can be a
  // different column, and joining the two would glue a bullet to a stranger's sentence.
  const marker = segments[0];
  const after = segments[1];
  if (marker && after && LONE_MARKER_RE.test(marker.text) && after.x0 - marker.x1 <= MARKER_TAB_EM * after.size) {
    segments.splice(0, 2, mergeSegments(marker, after));
  }
  return segments;
}

/** Groups runs into lines (top to bottom), each split into segments. */
export function buildLines(runs: readonly TextRun[]): Line[] {
  const sorted = [...runs].filter((r) => r.text.trim()).sort((a, b) => a.y - b.y || a.x - b.x);
  const clusters: { y: number; size: number; runs: TextRun[] }[] = [];
  for (const r of sorted) {
    // Compare with the most recent clusters (a superscript may have started a cluster slightly above).
    let target: { y: number; size: number; runs: TextRun[] } | undefined;
    for (let i = clusters.length - 1; i >= 0 && i >= clusters.length - 3; i--) {
      const c = clusters[i];
      if (c && Math.abs(r.y - c.y) <= SAME_LINE_EM * Math.min(r.size, c.size)) {
        target = c;
        break;
      }
    }
    if (target) {
      target.runs.push(r);
      if (r.size > target.size) target.size = r.size;
    } else {
      clusters.push({ y: r.y, size: r.size, runs: [r] });
    }
  }
  const lines: Line[] = [];
  for (const c of clusters) {
    const byX = [...c.runs].sort((a, b) => a.x - b.x);
    const segments = splitSegments(byX);
    if (segments.length) lines.push(makeLine(segments));
  }
  return lines.sort((a, b) => a.y - b.y || a.x0 - b.x0);
}
