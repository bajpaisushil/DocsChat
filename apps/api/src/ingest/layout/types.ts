/**
 * Internal geometry types for PDF layout analysis. Coordinates are in a normalised page space:
 * origin at the top-left of the page as displayed (page /Rotate already applied), y grows
 * downwards, units are PDF points at scale 1.
 */

/** One positioned run of text, as produced by the PDF text layer. */
export interface TextRun {
  text: string;
  /** Left edge. */
  x: number;
  /** Baseline. */
  y: number;
  width: number;
  /** Font size (em height). */
  size: number;
  /** Opaque font id (only compared for equality, e.g. to tell bold headings from body text). */
  font: string;
}

/** A horizontal stretch of a line without a large gap: a table cell, a column's text, a whole prose line. */
export interface Segment {
  text: string;
  x0: number;
  x1: number;
  /** Baseline. */
  y: number;
  size: number;
  font: string;
}

export interface Line {
  /** Baseline. */
  y: number;
  x0: number;
  x1: number;
  /** Dominant (most characters) font size. */
  size: number;
  /** Dominant font id. */
  font: string;
  /** Left to right; never empty. */
  segments: Segment[];
  /** Segment texts joined with a single space. */
  text: string;
}

export interface PageLines {
  /** 1-based page number. */
  page: number;
  width: number;
  height: number;
  /** Top to bottom. */
  lines: Line[];
}

/** Document-wide typography, measured before blocks are built. */
export interface DocStyle {
  /** Most common font size by characters. */
  bodySize: number;
  /** Most common font id by characters. */
  bodyFont: string;
  /** Typical baseline-to-baseline distance of body text. */
  leading: number;
  /** Distinct heading font sizes (rounded), largest first. Index + 1 = heading level. */
  headingSizes: number[];
  /** The document uses ARTICLE / CHAPTER / PART headings above "Section" headings. */
  hasArticleHeadings: boolean;
}
