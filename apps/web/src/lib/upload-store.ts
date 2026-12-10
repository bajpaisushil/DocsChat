"use client";

import type { DocumentDTO } from "@docschat/shared";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { api, ApiError, errorMessage, isApiError } from "./api";
import { duplicateDocumentId, hashFile, precheckFile, uploadFile } from "./upload";

/**
 * Upload queue that lives outside React, so uploads keep going while the user moves around.
 * Per file: check (hash + duplicate match) → maybe ask "new version of X?" → upload → done.
 */

export type UploadPhase = "checking" | "awaiting_choice" | "uploading" | "finishing" | "done" | "error";

export interface UploadItem {
  id: string;
  file: File;
  name: string;
  size: number;
  phase: UploadPhase;
  /** 0..1 of bytes sent. */
  progress: number;
  error: string | null;
  /** Upload as a new version of this document. */
  targetDocument: DocumentDTO | null;
  /** A document this file may be a new version of (waiting for the user's choice). */
  candidate: DocumentDTO | null;
  /** The resulting document once the upload completed. */
  document: DocumentDTO | null;
}

export interface UploadHooks {
  /** Exact same bytes already exist: nothing is uploaded. */
  onDuplicate: (existing: DocumentDTO | null, fileName: string) => void;
  onUploaded: (doc: DocumentDTO, fileName: string) => void;
}

type Choice = "new_version" | "separate" | "cancel";

let items: UploadItem[] = [];
const listeners = new Set<() => void>();
const choiceResolvers = new Map<string, (choice: Choice) => void>();
const aborters = new Map<string, AbortController>();
const MAX_PARALLEL = 2;
let active = 0;
const waiting: (() => void)[] = [];
let counter = 0;

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function patch(id: string, changes: Partial<UploadItem>) {
  items = items.map((item) => (item.id === id ? { ...item, ...changes } : item));
  emit();
}

function removeItem(id: string) {
  items = items.filter((item) => item.id !== id);
  emit();
}

const getItem = (id: string) => items.find((item) => item.id === id);

export function useUploads(): UploadItem[] {
  return useSyncExternalStore(
    subscribe,
    () => items,
    () => EMPTY,
  );
}
const EMPTY: UploadItem[] = [];

async function acquire() {
  if (active < MAX_PARALLEL) {
    active++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
  active++;
}

function release() {
  active--;
  waiting.shift()?.();
}

function askChoice(id: string): Promise<Choice> {
  return new Promise((resolve) => choiceResolvers.set(id, resolve));
}

/** Called by the "Is this a new version of X?" dialog. */
export function resolveChoice(id: string, choice: Choice) {
  const resolve = choiceResolvers.get(id);
  choiceResolvers.delete(id);
  resolve?.(choice);
}

export function cancelUpload(id: string) {
  aborters.get(id)?.abort();
  resolveChoice(id, "cancel");
  removeItem(id);
}

export function dismissUpload(id: string) {
  removeItem(id);
}

async function process(client: QueryClient, id: string, hooks: UploadHooks) {
  const initial = getItem(id);
  if (!initial) return;
  const controller = new AbortController();
  aborters.set(id, controller);
  const { file } = initial;
  try {
    patch(id, { phase: "checking", error: null, progress: 0 });
    const sha256 = await hashFile(file);
    if (controller.signal.aborted) return;
    const match = await api.documents.match({ filename: file.name, sha256, sizeBytes: file.size }, controller.signal);
    if (match.duplicate) {
      removeItem(id);
      hooks.onDuplicate(match.duplicate, file.name);
      return;
    }

    let target = getItem(id)?.targetDocument ?? null;
    if (!target && match.versionCandidate) {
      patch(id, { phase: "awaiting_choice", candidate: match.versionCandidate });
      const choice = await askChoice(id);
      if (choice === "cancel") {
        removeItem(id);
        return;
      }
      target = choice === "new_version" ? match.versionCandidate : null;
      patch(id, { candidate: null, targetDocument: target });
    }

    patch(id, { phase: "uploading", progress: 0 });
    await acquire();
    let doc: DocumentDTO;
    try {
      doc = await uploadFile({
        file,
        sha256,
        documentId: target?.id,
        signal: controller.signal,
        onProgress: (fraction) => {
          const current = getItem(id);
          // Throttle store updates to whole percents.
          if (current && Math.floor(fraction * 100) !== Math.floor(current.progress * 100)) {
            patch(id, { progress: fraction, phase: fraction >= 1 ? "finishing" : "uploading" });
          }
        },
      });
    } finally {
      release();
    }
    patch(id, { phase: "done", progress: 1, document: doc });
    client.setQueryData<DocumentDTO[]>(["documents"], (old) =>
      old ? [doc, ...old.filter((d) => d.id !== doc.id)] : old,
    );
    void client.invalidateQueries({ queryKey: ["documents"] });
    void client.invalidateQueries({ queryKey: ["document", doc.id] });
    hooks.onUploaded(doc, file.name);
    window.setTimeout(() => removeItem(id), 2400);
  } catch (err) {
    if (controller.signal.aborted || (isApiError(err) && err.code === "aborted")) return;
    const duplicateId = duplicateDocumentId(err);
    if (duplicateId) {
      removeItem(id);
      const existing = client.getQueryData<DocumentDTO[]>(["documents"])?.find((d) => d.id === duplicateId) ?? null;
      hooks.onDuplicate(existing, file.name);
      void client.invalidateQueries({ queryKey: ["documents"] });
      return;
    }
    patch(id, { phase: "error", error: friendlyUploadError(err) });
  } finally {
    aborters.delete(id);
  }
}

function friendlyUploadError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "payload_too_large") return err.message || "This file is too large to upload.";
    if (err.code === "rate_limited") return "Too many uploads at once. Wait a moment, then try again.";
    return err.message;
  }
  return errorMessage(err, "The upload failed. Check your connection and try again.");
}

export interface EnqueueOptions {
  maxUploadMb: number | null;
  /** Upload every file as a new version of this document. */
  targetDocument?: DocumentDTO | null;
  hooks: UploadHooks;
}

/** Add files to the queue. Returns files rejected up-front with a reason. */
export function enqueueUploads(
  client: QueryClient,
  files: readonly File[],
  { maxUploadMb, targetDocument = null, hooks }: EnqueueOptions,
): { file: File; reason: string }[] {
  const rejected: { file: File; reason: string }[] = [];
  for (const file of files) {
    const reason = precheckFile(file, maxUploadMb);
    if (reason) {
      rejected.push({ file, reason });
      continue;
    }
    const id = `upload-${++counter}`;
    items = [
      ...items,
      {
        id,
        file,
        name: file.name,
        size: file.size,
        phase: "checking",
        progress: 0,
        error: null,
        targetDocument,
        candidate: null,
        document: null,
      },
    ];
    emit();
    void process(client, id, hooks);
  }
  return rejected;
}

export function retryUpload(client: QueryClient, id: string, hooks: UploadHooks) {
  const item = getItem(id);
  if (!item || item.phase !== "error") return;
  void process(client, id, hooks);
}
