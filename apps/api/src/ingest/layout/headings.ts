import { endsSentence, isAllCaps, parseListMarker, parseNumbering, wordCount } from './text.js';
import type { DocStyle, Line } from './types.js';

/* ------------------------------------------------------------------------------------------------
 * Heading detection.
 *
 * A line is a heading when it is
 *   - notably larger than body text (≥ 1.15× the median body size), or
 *   - numbered like a heading (1. / 1.2 / 1.2.3 / Section 4 / ARTICLE IV / Appendix B) and set apart
 *     from body text (different font, slightly larger, or standing alone), or
 *   - a short ALL-CAPS line standing alone or in a different font, or
 *   - a short line in a different font (bold) standing alone and followed by body text.
 * Sentences (terminal punctuation) are never headings unless they are set in a large font.
 * Level: decimal numbering depth when numbered ("1.2" -> 2); else the rank of the font size among the
 * document's heading sizes; body-size headings come below all sized ones.
 * ---------------------------------------------------------------------------------------------- */

export const HEADING_SIZE_RATIO = 1.15;

export interface HeadingNeighbours {
  prev?: Line | undefined;
  next?: Line | undefined;
}

const roundSize = (size: number) => Math.round(size * 2) / 2;

/** Heading level for a font size (1 = largest heading size in the document). */
export function levelForSize(size: number, style: DocStyle): number {
  const idx = style.headingSizes.findIndex((s) => Math.abs(s - roundSize(size)) < 0.75);
  if (idx >= 0) return Math.min(6, idx + 1);
  if (size >= style.bodySize * HEADING_SIZE_RATIO) {
    const larger = style.headingSizes.filter((s) => s > size).length;
    return Math.min(6, larger + 1);
  }
  return Math.min(6, style.headingSizes.length + 1);
}

/** Returns the heading level of a line, or null when it is not a heading. */
export function classifyHeading(line: Line, around: HeadingNeighbours, style: DocStyle): number | null {
  const text = line.text.trim();
  const words = wordCount(text);
  if (!words || words > 20 || text.length > 160) return null;
  if (!/\p{L}/u.test(text)) return null; // numbers / symbols only
  const ratio = line.size / style.bodySize;
  const numbering = parseNumbering(text);
  const terminal = /[.!?;,]$/.test(text) && !/^\d+(?:\.\d+)*\.$/.test(text);
  const distinctFont = line.font !== style.bodyFont;
  const lead = style.leading * (line.size / style.bodySize);
  const { prev, next } = around;
  const apartBefore = !prev || line.y - prev.y >= 1.35 * lead || prev.font !== line.font || Math.abs(prev.size - line.size) > 0.5;
  const apartAfter = !next || next.y - line.y >= 1.35 * lead || next.font !== line.font || Math.abs(next.size - line.size) > 0.5;
  const standalone = apartBefore && apartAfter;
  const bullet = parseListMarker(text);
  const numberedLevel = (): number => {
    if (!numbering) return levelForSize(line.size, style);
    switch (numbering.kind) {
      case 'decimal':
        return Math.min(6, numbering.depth);
      case 'section':
        return style.hasArticleHeadings ? 2 : 1;
      default:
        return 1;
    }
  };

  if (ratio >= HEADING_SIZE_RATIO && !(terminal && words > 12)) {
    return numbering?.kind === 'decimal' ? numberedLevel() : numbering ? numberedLevel() : levelForSize(line.size, style);
  }
  if (terminal) return null;

  if (numbering && numbering.rest && words <= 14) {
    const styled = distinctFont || ratio >= 1.05;
    if (numbering.kind === 'decimal' && numbering.depth === 1) {
      // "1. Receipts" could be a numbered list item; require heading styling.
      if (styled && apartBefore) return numberedLevel();
    } else if (styled || standalone) {
      return numberedLevel();
    }
  }
  if (bullet && !numbering) return null;
  if (isAllCaps(text) && words <= 10 && (standalone || distinctFont) && !endsSentence(text)) {
    return numbering ? numberedLevel() : Math.min(6, levelForSize(line.size, style));
  }
  if (
    distinctFont &&
    words <= 12 &&
    standalone &&
    /^[\p{Lu}\d]/u.test(text) &&
    next !== undefined &&
    next.font === style.bodyFont &&
    !bullet
  ) {
    return levelForSize(line.size, style);
  }
  return null;
}
