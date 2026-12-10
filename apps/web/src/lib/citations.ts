/**
 * Citation markers: answers cite sources as `[1]`, `[1][3]` or `[1, 3]`. A tiny remark plugin
 * turns markers found in plain text into `<cite data-markers="1,3">` elements that the
 * markdown renderer maps to chips. Code spans and code blocks are separate node types, so a
 * `[1]` inside code is never touched.
 */

const MARKER_RE = /\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\]/g;

export type MarkerPart = string | number[];

/** Split text into literal strings and marker groups: "a [1][2] b" → ["a ", [1], [2], " b"]. */
export function splitMarkers(text: string): MarkerPart[] {
  const parts: MarkerPart[] = [];
  let last = 0;
  for (const match of text.matchAll(MARKER_RE)) {
    const index = match.index ?? 0;
    if (index > last) parts.push(text.slice(last, index));
    const numbers = (match[1] ?? "")
      .split(",")
      .map((n) => Number.parseInt(n.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    parts.push(numbers);
    last = index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Every distinct marker number in order of first appearance. */
export function markersIn(text: string): number[] {
  const seen = new Set<number>();
  for (const part of splitMarkers(text)) {
    if (typeof part !== "string") for (const n of part) seen.add(n);
  }
  return [...seen];
}

/** While streaming, hide a half-received marker at the very end ("… text [1") to avoid flicker. */
export function trimPartialMarker(text: string): string {
  return text.replace(/\[\d{0,3}(?:\s*,\s*\d{0,3})*\s*,?\s*$/, "");
}

/**
 * While an answer is still streaming, close a dangling `**` or inline code span (or an open code
 * fence) so raw markdown never flashes on screen. Complete answers are rendered as-is.
 */
export function healPartialMarkdown(text: string): string {
  const fences = text.match(/^```/gm)?.length ?? 0;
  if (fences % 2 === 1) return `${text}\n\`\`\``;
  const prose = text.replace(/^```[\s\S]*?^```/gm, "");
  const ticks = prose.match(/`/g)?.length ?? 0;
  if (ticks % 2 === 1) {
    return /`\s*$/.test(text) ? text.replace(/`\s*$/, "") : `${text}\``;
  }
  const strong = prose.replace(/`[^`]*`/g, "").match(/\*\*/g)?.length ?? 0;
  if (strong % 2 === 1) {
    return /\*\*\s*$/.test(text) ? text.replace(/\*\*\s*$/, "") : `${text.trimEnd()}**`;
  }
  return text;
}

/** Remove markers entirely (used for copy-to-clipboard of plain answers). */
export function stripMarkers(text: string): string {
  return text.replace(/\s?\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\]/g, "");
}

interface MdNode {
  type: string;
  value?: string;
  label?: string | null;
  referenceType?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

function citationNode(markers: number[]): MdNode {
  return {
    type: "citation",
    data: { hName: "cite", hProperties: { dataMarkers: markers.join(",") } },
  };
}

function transformChildren(node: MdNode): void {
  if (!node.children) return;
  const next: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string") {
      for (const part of splitMarkers(child.value)) {
        next.push(typeof part === "string" ? { type: "text", value: part } : citationNode(part));
      }
      continue;
    }
    // "[1]" becomes a link reference when the text also contains a "[1]: …" definition.
    if (child.type === "linkReference" && child.referenceType !== "full" && /^\d{1,3}$/.test(child.label ?? "")) {
      next.push(citationNode([Number(child.label)]));
      continue;
    }
    transformChildren(child);
    next.push(child);
  }
  node.children = next;
}

/** remark plugin: `remarkPlugins={[remarkGfm, remarkCitations]}`. */
export function remarkCitations() {
  return (tree: MdNode) => {
    transformChildren(tree);
  };
}

/** Parse the `data-markers` property placed by {@link remarkCitations}. */
export function parseMarkerProperty(value: unknown): number[] {
  const raw = Array.isArray(value) ? value.join(",") : typeof value === "string" || typeof value === "number" ? String(value) : "";
  return raw
    .split(",")
    .map((n) => Number.parseInt(n, 10))
    .filter((n) => Number.isFinite(n) && n > 0);
}
