import type { HeadingBlock, ListBlock, ParagraphBlock } from '../types.js';
import { classifyHeading } from './headings.js';
import { endsSentence, joinWrappedLines, parseListMarker, parseNumbering } from './text.js';
import type { DocStyle, Line } from './types.js';

/* ------------------------------------------------------------------------------------------------
 * Non-table lines of one column flow -> headings, paragraphs and lists.
 *
 * Paragraph breaks: extra vertical space (≥ 0.3 em beyond the leading), a font-size change, a first-line indent
 * after a sentence end, or a short last line ending a sentence. Lines are joined with
 * de-hyphenation. Bullet / numbered lines start list items; indented lines right below continue them.
 * ---------------------------------------------------------------------------------------------- */

export type TextBlock = HeadingBlock | ParagraphBlock | ListBlock;

/** Extra vertical space (in ems) beyond the normal leading that marks a paragraph break. */
const PARA_EXTRA_EM = 0.3;

export function textLinesToBlocks(lines: readonly Line[], page: number, style: DocStyle): TextBlock[] {
  const blocks: TextBlock[] = [];
  if (!lines.length) return blocks;
  const left = Math.min(...lines.map((l) => l.x0));
  const right = Math.max(...lines.map((l) => l.x1));
  const width = Math.max(1, right - left);

  const levels = lines.map((line, i) => classifyHeading(line, { prev: lines[i - 1], next: lines[i + 1] }, style));

  let para: Line[] = [];
  let list: { ordered: boolean; markerX: number; items: string[][]; lastLine: Line } | null = null;

  const flushPara = () => {
    if (para.length) {
      const text = joinWrappedLines(para.map((l) => l.text));
      if (text) blocks.push({ type: 'paragraph', page, text });
    }
    para = [];
  };
  const flushList = () => {
    if (list?.items.length) {
      blocks.push({
        type: 'list',
        page,
        ordered: list.ordered,
        items: list.items.map((item) => joinWrappedLines(item)).filter(Boolean),
      });
    }
    list = null;
  };
  const leadFor = (line: Line) => style.leading * (line.size / style.bodySize);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const prev = lines[i - 1];
    const level = levels[i];

    if (level != null) {
      flushPara();
      flushList();
      const last = blocks[blocks.length - 1];
      // A heading wrapped over two lines: same style, tight spacing, second line not numbered itself.
      if (
        last?.type === 'heading' &&
        prev &&
        levels[i - 1] === level &&
        prev.font === line.font &&
        Math.abs(prev.size - line.size) < 0.5 &&
        line.y - prev.y <= 1.5 * line.size &&
        !parseNumbering(line.text)
      ) {
        last.text = joinWrappedLines([last.text, line.text]);
      } else {
        blocks.push({ type: 'heading', page, level, text: line.text.trim() });
      }
      continue;
    }

    const marker = parseListMarker(line.text);
    if (marker) {
      flushPara();
      const sameList =
        list !== null &&
        list.ordered === marker.ordered &&
        Math.abs(line.x0 - list.markerX) <= 1.5 * line.size &&
        line.y - list.lastLine.y <= 3 * leadFor(line);
      if (!sameList) {
        flushList();
        list = { ordered: marker.ordered, markerX: line.x0, items: [], lastLine: line };
      }
      if (list) {
        list.items.push([marker.rest]);
        list.lastLine = line;
      }
      continue;
    }

    if (list) {
      const item = list.items[list.items.length - 1];
      const continues =
        item !== undefined &&
        line.x0 >= list.markerX + 0.4 * line.size &&
        line.y - list.lastLine.y <= leadFor(line) + PARA_EXTRA_EM * line.size &&
        Math.abs(line.size - list.lastLine.size) < 0.5;
      if (continues) {
        item.push(line.text);
        list.lastLine = line;
        continue;
      }
      flushList();
    }

    const last = para[para.length - 1];
    if (last && !startsParagraph(last, line, left, width, leadFor(last))) {
      para.push(line);
    } else {
      flushPara();
      para = [line];
    }
  }
  flushPara();
  flushList();
  return blocks;
}

function startsParagraph(prev: Line, line: Line, left: number, width: number, lead: number): boolean {
  if (line.y - prev.y > lead + Math.max(PARA_EXTRA_EM * prev.size, 2)) return true;
  if (line.y < prev.y) return true;
  if (Math.abs(line.size - prev.size) > 0.15 * prev.size) return true;
  const prevEnds = endsSentence(prev.text);
  if (prevEnds && line.x0 > prev.x0 + 1.2 * line.size && line.x0 - left > 1.2 * line.size) return true;
  if (prevEnds && prev.x1 < left + width * 0.8) return true;
  return false;
}
