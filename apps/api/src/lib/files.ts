import type { FileKind } from '@docschat/shared';
import { unsupportedFileType } from './errors.js';

/** Every kind we can ingest, in the order the UI lists them. */
export const ALLOWED_KINDS: FileKind[] = ['pdf', 'docx', 'txt', 'md', 'csv', 'xlsx'];

const EXTENSION_KINDS: Record<string, FileKind> = {
  pdf: 'pdf',
  docx: 'docx',
  txt: 'txt',
  md: 'md',
  csv: 'csv',
  xlsx: 'xlsx',
};

const CANONICAL_MIME: Record<FileKind, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export function fileExtension(filename: string): string {
  const base = filename.replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** Kind implied by the extension, or throws 415 with a message the UI can show as-is. */
export function kindFromFilename(filename: string): FileKind {
  const ext = fileExtension(filename);
  const kind = EXTENSION_KINDS[ext];
  if (kind) return kind;
  if (ext === 'doc') throw unsupportedFileType('Old .doc files are not supported. Please save it as .docx and upload again.');
  if (ext === 'xls') throw unsupportedFileType('Old .xls files are not supported. Please save it as .xlsx and upload again.');
  throw unsupportedFileType(
    'This file type is not supported. Upload a PDF, Word (.docx), text (.txt), Markdown (.md), CSV or Excel (.xlsx) file.',
  );
}

export function mimeTypeFor(kind: FileKind): string {
  return CANONICAL_MIME[kind];
}

/** `inline` Content-Disposition with an ASCII fallback and an RFC 5987 UTF-8 filename. */
export function inlineContentDisposition(filename: string): string {
  const clean = filename.replace(/[\r\n"\\]/g, '_');
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
