import type { DocumentDTO, FileKind } from "@docschat/shared";
import { api, ApiError, networkError, toApiError } from "./api";
import { sha256Hex } from "./sha256";

export const SUPPORTED_EXTENSIONS: readonly FileKind[] = ["pdf", "docx", "txt", "md", "csv", "xlsx"];
export const ACCEPT_ATTRIBUTE = ".pdf,.docx,.txt,.md,.markdown,.csv,.xlsx";

const MIME_BY_KIND: Record<FileKind, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot === -1 ? "" : filename.slice(dot + 1).toLowerCase();
}

export function kindOf(filename: string): FileKind | null {
  const ext = extensionOf(filename);
  if (ext === "markdown") return "md";
  return (SUPPORTED_EXTENSIONS as readonly string[]).includes(ext) ? (ext as FileKind) : null;
}

/** A friendly reason the file can't be uploaded, or null when it looks fine. */
export function precheckFile(file: File, maxUploadMb: number | null): string | null {
  const ext = extensionOf(file.name);
  if (ext === "doc") return "Old Word files (.doc) aren't supported. Please save it as .docx and upload again.";
  if (ext === "xls") return "Old Excel files (.xls) aren't supported. Please save it as .xlsx and upload again.";
  if (!kindOf(file.name)) {
    return "This file type isn't supported. Upload a PDF, Word (.docx), text, Markdown, CSV or Excel (.xlsx) file.";
  }
  if (file.size === 0) return "This file is empty.";
  if (maxUploadMb && file.size > maxUploadMb * 1024 * 1024) {
    return `This file is larger than the ${maxUploadMb} MB limit.`;
  }
  return null;
}

export function mimeTypeOf(file: File): string {
  const kind = kindOf(file.name);
  return file.type || (kind ? MIME_BY_KIND[kind] : "application/octet-stream");
}

export async function hashFile(file: File): Promise<string> {
  return sha256Hex(await file.arrayBuffer());
}

function putPart(
  url: string,
  blob: Blob,
  signal: AbortSignal | undefined,
  onProgress: (loadedBytes: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError(0, "aborted", "Cancelled."));
      return;
    }
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onload = () => {
      signal?.removeEventListener("abort", onAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(blob.size);
        resolve();
        return;
      }
      void toApiError(new Response(xhr.responseText || null, { status: xhr.status })).then(reject, reject);
    };
    xhr.onerror = () => {
      signal?.removeEventListener("abort", onAbort);
      reject(networkError(new TypeError("Network request failed")));
    };
    xhr.onabort = () => {
      signal?.removeEventListener("abort", onAbort);
      reject(new ApiError(0, "aborted", "Cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    xhr.send(blob);
  });
}

const isTransient = (err: unknown) =>
  err instanceof ApiError && (err.code === "network" || err.status >= 500 || err.status === 429);

export interface UploadOptions {
  file: File;
  sha256: string;
  /** Upload as a new version of this document. */
  documentId?: string;
  signal?: AbortSignal;
  /** Called with 0..1 as bytes are sent. */
  onProgress?: (fraction: number) => void;
}

/**
 * Chunked upload: create → PUT each part (≤ partSize, retried once on transient errors) →
 * complete. On failure the half-finished upload is cancelled server-side.
 */
export async function uploadFile({ file, sha256, documentId, signal, onProgress }: UploadOptions): Promise<DocumentDTO> {
  const created = await api.uploads.create(
    {
      filename: file.name,
      sizeBytes: file.size,
      mimeType: mimeTypeOf(file),
      sha256,
      ...(documentId ? { documentId } : {}),
    },
    signal,
  );

  try {
    let sentBytes = 0;
    onProgress?.(0);
    for (let part = 0; part < created.totalParts; part++) {
      const start = part * created.partSize;
      const blob = file.slice(start, Math.min(file.size, start + created.partSize));
      const report = (loaded: number) => onProgress?.(Math.min(1, (sentBytes + loaded) / Math.max(1, file.size)));
      try {
        await putPart(api.uploads.partUrl(created.uploadId, part), blob, signal, report);
      } catch (err) {
        if (!isTransient(err)) throw err;
        await new Promise((r) => setTimeout(r, 800));
        await putPart(api.uploads.partUrl(created.uploadId, part), blob, signal, report);
      }
      sentBytes += blob.size;
    }
    onProgress?.(1);
    const completed = await api.uploads.complete(created.uploadId, signal);
    return completed.document;
  } catch (err) {
    const keep = err instanceof ApiError && (err.code === "duplicate_document" || err.code === "unsupported_file_type");
    // The server already deleted the version for duplicates / wrong types; otherwise clean up.
    if (!keep) void api.uploads.abort(created.uploadId).catch(() => undefined);
    throw err;
  }
}

/** `details.documentId` from a 409 duplicate_document error, if present. */
export function duplicateDocumentId(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== "duplicate_document") return null;
  const details = err.details;
  if (typeof details === "object" && details !== null && "documentId" in details) {
    return typeof details.documentId === "string" ? details.documentId : null;
  }
  return null;
}
