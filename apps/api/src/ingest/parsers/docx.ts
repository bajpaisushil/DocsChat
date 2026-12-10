import mammoth from 'mammoth';
import { NodeType, parse, type HTMLElement, type Node } from 'node-html-parser';
import { ParseError, type ParsedBlock, type ParsedDocument } from '../types.js';
import { MESSAGES, cleanCell, damaged, headerLike, makeDocument, makeTable, titleFromBlocks } from './common.js';

/* ------------------------------------------------------------------------------------------------
 * DOCX: mammoth -> semantic HTML -> node-html-parser -> blocks.
 * h1-h6 -> headings, p -> paragraphs, ul/ol -> lists (nested items flattened), tables -> table
 * blocks (header from <th> cells, else the first row when it looks like a header). Images are
 * dropped before they are base64-encoded into the HTML.
 * ---------------------------------------------------------------------------------------------- */

const isElement = (node: Node): node is HTMLElement => node.nodeType === NodeType.ELEMENT_NODE;
const normalise = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Text of an element without the text of nested lists (for list items). */
function ownText(el: HTMLElement): string {
  const parts: string[] = [];
  for (const child of el.childNodes) {
    if (isElement(child) && (child.tagName === 'UL' || child.tagName === 'OL')) continue;
    parts.push(isElement(child) ? ownText(child) : child.text);
  }
  return normalise(parts.join(' '));
}

function listItems(list: HTMLElement, out: string[]): void {
  for (const li of list.childNodes) {
    if (!isElement(li) || li.tagName !== 'LI') continue;
    const text = ownText(li);
    if (text) out.push(text);
    for (const nested of li.childNodes) {
      if (isElement(nested) && (nested.tagName === 'UL' || nested.tagName === 'OL')) listItems(nested, out);
    }
  }
}

function tableBlock(table: HTMLElement): ParsedBlock | null {
  const rows: string[][] = [];
  let headerRow = false;
  const trs = table.querySelectorAll('tr').filter((tr) => tr.closest('table') === table);
  trs.forEach((tr, i) => {
    const cells: string[] = [];
    let allTh = true;
    for (const cell of tr.childNodes) {
      if (!isElement(cell) || (cell.tagName !== 'TD' && cell.tagName !== 'TH')) continue;
      if (cell.tagName !== 'TH') allTh = false;
      cells.push(cleanCell(cell.text));
      const span = Math.min(50, Number(cell.getAttribute('colspan') ?? '1') || 1);
      for (let s = 1; s < span; s++) cells.push('');
    }
    if (i === 0 && cells.length && allTh) headerRow = true;
    rows.push(cells);
  });
  if (!rows.length) return null;
  const first = rows[0] ?? [];
  const useHeader = headerRow || (rows.length > 1 && headerLike(first, rows.slice(1)));
  return makeTable(rows, { header: useHeader ? 'first' : 'none' });
}

function walk(nodes: readonly Node[], blocks: ParsedBlock[]): void {
  for (const node of nodes) {
    if (!isElement(node)) {
      const text = normalise(node.text);
      if (text) blocks.push({ type: 'paragraph', page: null, text });
      continue;
    }
    const tag = node.tagName;
    const heading = /^H([1-6])$/.exec(tag);
    if (heading?.[1]) {
      const text = normalise(node.text);
      if (text) blocks.push({ type: 'heading', page: null, level: Number(heading[1]), text });
    } else if (tag === 'P') {
      const text = normalise(node.text);
      if (text) blocks.push({ type: 'paragraph', page: null, text });
    } else if (tag === 'UL' || tag === 'OL') {
      const items: string[] = [];
      listItems(node, items);
      if (items.length) blocks.push({ type: 'list', page: null, ordered: tag === 'OL', items });
    } else if (tag === 'TABLE') {
      const table = tableBlock(node);
      if (table) blocks.push(table);
    } else {
      walk(node.childNodes, blocks);
    }
  }
}

export async function parseDocx(buf: Buffer): Promise<ParsedDocument> {
  let html: string;
  try {
    const result = await mammoth.convertToHtml(
      { buffer: buf },
      { convertImage: mammoth.images.imgElement(() => Promise.resolve({ src: '' })), externalFileAccess: false },
    );
    html = result.value;
  } catch (err) {
    throw damaged(err);
  }
  const blocks: ParsedBlock[] = [];
  walk(parse(html).childNodes, blocks);
  if (!blocks.length) throw new ParseError(MESSAGES.noText, true);
  return makeDocument(blocks, { title: titleFromBlocks(blocks) });
}
