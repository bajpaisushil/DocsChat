import type { FileKind } from './types.js';

/* ------------------------------------------------------------------------------------------------
 * File type sniffing (contract: DetectFileKindFn in ./types.ts). Magic bytes first, extension second:
 *   %PDF-            -> pdf (anywhere in the first 1 KB, as PDF readers allow)
 *   PK\x03\x04 zip   -> docx when it has [Content_Types].xml + word/, xlsx with xl/; other zips -> null
 *   OLE2 (legacy .doc/.xls, or password-protected Office files), images, archives, executables -> null
 *   text kinds (.txt .md .markdown .csv) only when the bytes are text: UTF-8 (or UTF-16 with a BOM,
 *   or plausible 8-bit legacy text) without NUL bytes or control characters.
 * ---------------------------------------------------------------------------------------------- */

const TEXT_EXTENSIONS: Record<string, FileKind> = {
  txt: 'txt',
  text: 'txt',
  md: 'md',
  markdown: 'md',
  csv: 'csv',
};

const BINARY_MAGIC: readonly number[][] = [
  [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], // OLE2: .doc/.xls/.ppt, encrypted OOXML
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF
  [0x1f, 0x8b], // gzip
  [0x42, 0x5a, 0x68], // bzip2
  [0x37, 0x7a, 0xbc, 0xaf], // 7z
  [0x52, 0x61, 0x72, 0x21], // RAR
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x4d, 0x5a], // MZ (Windows executables)
  [0x25, 0x21, 0x50, 0x53], // PostScript
  [0x7b, 0x5c, 0x72, 0x74, 0x66], // RTF "{\rtf"
];

function startsWith(buf: Buffer, bytes: readonly number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  return bytes.every((b, i) => buf[offset + i] === b);
}

function extensionOf(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** Entry names of a ZIP archive (central directory; falls back to scanning local headers). */
export function zipEntryNames(buf: Buffer): string[] {
  const names: string[] = [];
  // End of central directory: 22 bytes + up to 64 KiB comment.
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) !== 0x06054b50) continue;
    const count = buf.readUInt16LE(i + 10);
    let p = buf.readUInt32LE(i + 16);
    for (let e = 0; e < count && p + 46 <= buf.length; e++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) break;
      const nameLen = buf.readUInt16LE(p + 28);
      const extraLen = buf.readUInt16LE(p + 30);
      const commentLen = buf.readUInt16LE(p + 32);
      names.push(buf.toString('utf8', p + 46, Math.min(buf.length, p + 46 + nameLen)));
      p += 46 + nameLen + extraLen + commentLen;
    }
    if (names.length) return names;
    break;
  }
  // Truncated or zip64 archive: walk the local file headers instead.
  let p = 0;
  while (p + 30 <= buf.length && buf.readUInt32LE(p) === 0x04034b50) {
    const flags = buf.readUInt16LE(p + 6);
    const size = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const extraLen = buf.readUInt16LE(p + 28);
    names.push(buf.toString('utf8', p + 30, Math.min(buf.length, p + 30 + nameLen)));
    if (flags & 0x08 && size === 0) break; // size only in the data descriptor: cannot skip reliably
    p += 30 + nameLen + extraLen + size;
  }
  return names;
}

function sniffZip(buf: Buffer): FileKind | null {
  const names = zipEntryNames(buf);
  if (!names.includes('[Content_Types].xml')) return null;
  if (names.some((n) => n.startsWith('word/'))) return 'docx';
  if (names.some((n) => n.startsWith('xl/'))) return 'xlsx';
  return null;
}

/** Share of characters that are control codes other than tab, newlines, form feed and escape. */
function controlRatio(text: string): number {
  let controls = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 32 && c !== 9 && c !== 10 && c !== 11 && c !== 12 && c !== 13 && c !== 27) || c === 127) controls++;
  }
  return text.length ? controls / text.length : 0;
}

/** True when the bytes are human-readable text (not binary renamed to .txt/.csv). */
export function looksLikeText(buf: Buffer): boolean {
  if (!buf.length) return true;
  let text: string;
  if (startsWith(buf, [0xff, 0xfe])) text = new TextDecoder('utf-16le').decode(buf.subarray(2, 1 << 20));
  else if (startsWith(buf, [0xfe, 0xff])) text = new TextDecoder('utf-16be').decode(buf.subarray(2, 1 << 20));
  else {
    if (buf.subarray(0, 1 << 20).includes(0)) return false;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      // Not UTF-8: accept plausible legacy 8-bit text (Windows-1252 exports), still without control bytes.
      text = new TextDecoder('windows-1252').decode(buf.subarray(0, 1 << 20));
    }
  }
  const sample = text.slice(0, 1 << 20);
  if (!sample.length) return true;
  if (sample.includes('\u0000')) return false;
  return controlRatio(sample) < 0.001;
}

export function detectFileKind(buf: Buffer, filename: string): FileKind | null {
  const head = buf.subarray(0, 1024);
  if (head.indexOf('%PDF-') >= 0) return 'pdf';
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) return sniffZip(buf);
  if (startsWith(buf, [0x50, 0x4b, 0x05, 0x06]) || startsWith(buf, [0x50, 0x4b, 0x07, 0x08])) return null; // empty/spanned zip
  if (BINARY_MAGIC.some((magic) => startsWith(buf, magic))) return null;
  const ext = extensionOf(filename);
  const textKind = TEXT_EXTENSIONS[ext];
  if (!textKind) return null;
  return looksLikeText(buf) ? textKind : null;
}
