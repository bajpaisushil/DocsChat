"use client";

import { useSyncExternalStore } from "react";

/**
 * A small AI model that runs inside the user's browser (in a worker, see public/browser-llm/worker.js).
 * It is optional: the user installs it from Settings, the weights live in this browser's Cache Storage,
 * and it only writes an answer when no other AI model could. Nothing here talks to our servers.
 */

export const BROWSER_MODEL_ID = "onnx-community/Qwen2.5-0.5B-Instruct";
/** The label stored with answers this model writes. */
export const BROWSER_MODEL_LABEL = "Qwen2.5 0.5B (in your browser)";

const STORAGE_KEY = "docschat.browserModel.v1";
const WORKER_URL = "/browser-llm/worker.js";
/** Cache Storage buckets transformers.js v4 writes to. */
const WEIGHTS_CACHE = "transformers-cache";
const CACHE_NAMES = [WEIGHTS_CACHE, "experimental_transformers-hash-cache"];
/** The download is about 470 MB; ask for a little headroom before starting. */
const NEEDED_BYTES = 600 * 1024 * 1024;
/** Progress stays indeterminate until the weights file (by far the largest) has started. */
const WEIGHTS_MIN_BYTES = 50 * 1024 * 1024;

export type BrowserDevice = "webgpu" | "wasm";
export type BrowserDtype = "q4f16" | "q8";

interface Target {
  device: BrowserDevice;
  dtype: BrowserDtype;
}

const WEIGHT_FILES: Record<BrowserDtype, string> = {
  q4f16: "onnx/model_q4f16.onnx",
  q8: "onnx/model_quantized.onnx",
};

export type BrowserModelState =
  | { status: "checking" }
  | { status: "unsupported"; reason: string }
  | { status: "absent" }
  | { status: "downloading"; progress: number | null; loadedBytes: number; totalBytes: number }
  | { status: "ready" }
  | { status: "error"; message: string };

export interface BrowserModelSnapshot {
  state: BrowserModelState;
  /** "Use it when no other AI model can answer". */
  enabled: boolean;
  /** Where the model runs (or would run) in this browser. */
  device: BrowserDevice | null;
  /**
   * The model is loaded in this tab but the browser did not keep its files (a private window, or
   * little free disk space): it works until the tab is closed or reloaded.
   */
  thisTabOnly: boolean;
}

interface Persisted {
  installed: boolean;
  enabled: boolean;
  device: BrowserDevice | null;
  dtype: BrowserDtype | null;
}

const DEFAULTS: Persisted = { installed: false, enabled: true, device: null, dtype: null };

/* ------------------------------------------------------------------ persisted choice */

function readPersisted(): Persisted {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return DEFAULTS;
    const record = value as Record<string, unknown>;
    return {
      installed: record.installed === true,
      enabled: record.enabled !== false,
      device: record.device === "webgpu" || record.device === "wasm" ? record.device : null,
      dtype: record.dtype === "q4f16" || record.dtype === "q8" ? record.dtype : null,
    };
  } catch {
    return DEFAULTS;
  }
}

function writePersisted(next: Persisted) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be blocked (private browsing); the model then simply isn't remembered.
  }
}

/* ------------------------------------------------------------------ store */

const SERVER_SNAPSHOT: BrowserModelSnapshot = {
  state: { status: "checking" },
  enabled: true,
  device: null,
  thisTabOnly: false,
};

let snapshot: BrowserModelSnapshot = SERVER_SNAPSHOT;
const listeners = new Set<() => void>();

function set(patch: Partial<BrowserModelSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  void ensureChecked();
  return () => {
    listeners.delete(listener);
  };
}

export function useBrowserModel(): BrowserModelSnapshot {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => SERVER_SNAPSHOT,
  );
}

/* ------------------------------------------------------------------ what this browser can do */

function unsupportedReason(): string | null {
  if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") {
    return "This browser can't run AI models. Try a recent version of Chrome, Edge, Firefox or Safari.";
  }
  if (typeof caches === "undefined") {
    return "This browser can't store the model here. That usually means private browsing is on, or the page isn't on a secure (https) connection.";
  }
  const memory: unknown = (navigator as unknown as { deviceMemory?: unknown }).deviceMemory;
  if (typeof memory === "number" && memory < 4) {
    return "This device doesn't have enough memory to run the model.";
  }
  return null;
}

interface GpuAdapterLike {
  features: { has(name: string): boolean };
}

function isGpuAdapter(value: unknown): value is GpuAdapterLike {
  if (typeof value !== "object" || value === null) return false;
  const features: unknown = (value as { features?: unknown }).features;
  return typeof features === "object" && features !== null && typeof (features as { has?: unknown }).has === "function";
}

/** WebGPU with half-float shaders runs the small 4-bit weights fast; everything else uses the processor. */
async function detectTarget(): Promise<Target> {
  try {
    const gpu: unknown = (navigator as unknown as { gpu?: unknown }).gpu;
    if (typeof gpu === "object" && gpu !== null) {
      const request: unknown = (gpu as { requestAdapter?: unknown }).requestAdapter;
      if (typeof request === "function") {
        const adapter: unknown = await (request as () => Promise<unknown>).call(gpu);
        if (isGpuAdapter(adapter) && adapter.features.has("shader-f16")) return { device: "webgpu", dtype: "q4f16" };
      }
    }
  } catch {
    // No usable graphics adapter: fall through to the processor.
  }
  return { device: "wasm", dtype: "q8" };
}

/** True when the weights for this variant are in the browser's Cache Storage. */
async function weightsCached(dtype: BrowserDtype): Promise<boolean> {
  const file = WEIGHT_FILES[dtype];
  const url = `https://huggingface.co/${BROWSER_MODEL_ID}/resolve/main/${file}`;
  for (const name of CACHE_NAMES) {
    try {
      if (!(await caches.has(name))) continue;
      const cache = await caches.open(name);
      if (await cache.match(url)) return true;
      const keys = await cache.keys();
      if (keys.some((request) => request.url.includes(BROWSER_MODEL_ID) && request.url.includes(file))) return true;
    } catch {
      // A cache that can't be read holds nothing we can rely on.
    }
  }
  return false;
}

async function hasRoom(): Promise<boolean> {
  try {
    const estimate = await navigator.storage.estimate();
    if (typeof estimate.quota !== "number" || typeof estimate.usage !== "number") return true;
    return estimate.quota - estimate.usage > NEEDED_BYTES;
  } catch {
    return true;
  }
}

let checking: Promise<void> | null = null;

function ensureChecked(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  checking ??= check();
  return checking;
}

async function check(): Promise<void> {
  const reason = unsupportedReason();
  if (reason) {
    set({ state: { status: "unsupported", reason } });
    return;
  }
  const saved = readPersisted();
  if (saved.installed && saved.device && saved.dtype && (await weightsCached(saved.dtype))) {
    set({ state: { status: "ready" }, enabled: saved.enabled, device: saved.device, thisTabOnly: false });
    return;
  }
  // Remembered as installed, but the browser has cleared the files since (or never kept them).
  if (saved.installed) writePersisted({ ...saved, installed: false });
  const target = await detectTarget();
  set({ state: { status: "absent" }, enabled: saved.enabled, device: target.device, thisTabOnly: false });
}

if (typeof window !== "undefined") {
  // Another tab installed or removed the model: look again (unless this tab is mid-download).
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY || snapshot.state.status === "downloading") return;
    checking = check();
  });
}

/* ------------------------------------------------------------------ the worker */

type WorkerMessage =
  | { type: "progress"; loaded: number; total: number }
  | { type: "ready" }
  | { type: "token"; id: string; text: string }
  | { type: "done"; id: string; text: string }
  | { type: "error"; id?: string; message: string };

function parseWorkerMessage(data: unknown): WorkerMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const m = data as Record<string, unknown>;
  switch (m.type) {
    case "progress":
      return typeof m.loaded === "number" && typeof m.total === "number"
        ? { type: "progress", loaded: m.loaded, total: m.total }
        : null;
    case "ready":
      return { type: "ready" };
    case "token":
    case "done":
      return typeof m.id === "string" && typeof m.text === "string" ? { type: m.type, id: m.id, text: m.text } : null;
    case "error":
      return {
        type: "error",
        id: typeof m.id === "string" ? m.id : undefined,
        message: typeof m.message === "string" ? m.message : "",
      };
    default:
      return null;
  }
}

interface LoadWaiter {
  target: Target;
  onProgress?: (loaded: number, total: number) => void;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface GenerationWaiter {
  onText?: (piece: string) => void;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

let worker: Worker | null = null;
/** What the worker holds in memory right now. */
let loaded: Target | null = null;
let loadWaiter: LoadWaiter | null = null;
let loadPromise: Promise<void> | null = null;
const generations = new Map<string, GenerationWaiter>();
let generationCount = 0;

function sameTarget(a: Target | null, b: Target): boolean {
  return !!a && a.device === b.device && a.dtype === b.dtype;
}

function getWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(WORKER_URL, { type: "module" });
  created.addEventListener("message", (event: MessageEvent<unknown>) => {
    const message = parseWorkerMessage(event.data);
    if (message) handleWorkerMessage(message);
  });
  // The worker script itself failed (missing file, or the browser ran out of memory).
  created.addEventListener("error", () => stopWorker(new Error("The model stopped unexpectedly.")));
  worker = created;
  return created;
}

function handleWorkerMessage(message: WorkerMessage) {
  switch (message.type) {
    case "progress":
      loadWaiter?.onProgress?.(message.loaded, message.total);
      return;
    case "ready":
      loadWaiter?.resolve();
      return;
    case "token":
      generations.get(message.id)?.onText?.(message.text);
      return;
    case "done":
      generations.get(message.id)?.resolve(message.text);
      return;
    case "error":
      if (message.id !== undefined) generations.get(message.id)?.reject(new Error(message.message));
      else loadWaiter?.reject(new Error(message.message));
      return;
  }
}

/** Ends the worker and fails whatever was waiting on it. */
function stopWorker(error: Error) {
  worker?.terminate();
  worker = null;
  loaded = null;
  loadWaiter?.reject(error);
  for (const waiter of [...generations.values()]) waiter.reject(error);
}

function loadInWorker(target: Target, onProgress?: (loaded: number, total: number) => void): Promise<void> {
  if (sameTarget(loaded, target)) return Promise.resolve();
  if (loadPromise && loadWaiter && sameTarget(loadWaiter.target, target)) return loadPromise;
  const previous = loadPromise ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(
      () =>
        new Promise<void>((resolve, reject) => {
          loadWaiter = { target, onProgress, resolve, reject };
          getWorker().postMessage({ type: "load", model: BROWSER_MODEL_ID, device: target.device, dtype: target.dtype });
        }),
    )
    .then(() => {
      loaded = target;
    })
    .finally(() => {
      loadWaiter = null;
      if (loadPromise === next) loadPromise = null;
    });
  loadPromise = next;
  return next;
}

/* ------------------------------------------------------------------ install / remove / switch */

function friendlyLoadError(error: unknown): string {
  const raw = error instanceof Error ? error.message.toLowerCase() : "";
  if (raw.includes("fetch") || raw.includes("network") || raw.includes("load failed")) {
    return "The download was interrupted. Check your connection and try again.";
  }
  if (raw.includes("quota") || raw.includes("storage")) {
    return "This browser doesn't have enough free space for the model (it needs about 600 MB).";
  }
  if (raw.includes("memory") || raw.includes("allocation")) {
    return "This device ran out of memory while starting the model.";
  }
  return "The model couldn't be set up in this browser. Try again, or use a recent version of Chrome or Edge.";
}

async function downloadAndLoad(target: Target): Promise<void> {
  set({ state: { status: "downloading", progress: null, loadedBytes: 0, totalBytes: 0 }, device: target.device });
  await loadInWorker(target, (loadedBytes, totalBytes) => {
    if (snapshot.state.status !== "downloading") return;
    const known = totalBytes >= WEIGHTS_MIN_BYTES;
    set({
      state: {
        status: "downloading",
        progress: known ? Math.min(1, loadedBytes / totalBytes) : null,
        loadedBytes: known ? loadedBytes : 0,
        totalBytes: known ? totalBytes : 0,
      },
    });
  });
}

/** The model's files are not (or no longer) in this browser, so it cannot answer until it is installed again. */
export class BrowserModelMissingError extends Error {}

/** Downloads the model into this browser and loads it. Resolves to true once it is ready. */
export async function installBrowserModel(): Promise<boolean> {
  await ensureChecked();
  const status = snapshot.state.status;
  if (status === "ready") return true;
  if (status !== "absent" && status !== "error") return false;

  if (!(await hasRoom())) {
    set({
      state: { status: "error", message: "This browser doesn't have enough free space for the model (it needs about 600 MB)." },
    });
    return false;
  }

  let target = await detectTarget();
  try {
    try {
      await downloadAndLoad(target);
    } catch (error) {
      if (target.device !== "webgpu") throw error;
      // The graphics chip was offered but couldn't run the model: use the processor instead.
      stopWorker(new Error("Restarting on the processor."));
      target = { device: "wasm", dtype: "q8" };
      await downloadAndLoad(target);
    }
  } catch (error) {
    stopWorker(new Error("The model could not be loaded."));
    set({ state: { status: "error", message: friendlyLoadError(error) }, device: target.device });
    return false;
  }

  // The model is loaded and can answer in this tab. Whether it is still here after a reload is up
  // to the browser: a private window lets the download through and then refuses to keep it. That is
  // no reason to throw the model away, only to say so.
  const kept = await weightsCached(target.dtype);
  writePersisted({ installed: true, enabled: snapshot.enabled, device: target.device, dtype: target.dtype });
  set({ state: { status: "ready" }, device: target.device, thisTabOnly: !kept });
  return true;
}

/** Deletes the model's files from this browser. */
export async function removeBrowserModel(): Promise<void> {
  stopWorker(new Error("The model was removed from this browser."));
  if (typeof caches !== "undefined") {
    for (const name of CACHE_NAMES) {
      try {
        await caches.delete(name);
      } catch {
        // A cache that can't be opened holds nothing to delete.
      }
    }
  }
  writePersisted({ ...readPersisted(), installed: false, device: null, dtype: null });
  if (snapshot.state.status === "unsupported") return;
  const target = await detectTarget();
  set({ state: { status: "absent" }, device: target.device, thisTabOnly: false });
}

export function setBrowserModelEnabled(enabled: boolean) {
  writePersisted({ ...readPersisted(), enabled });
  set({ enabled });
}

/** True when the model is installed in this browser and the user left it switched on. */
export function isBrowserModelActive(): boolean {
  if (typeof window === "undefined" || unsupportedReason() !== null) return false;
  const saved = readPersisted();
  return saved.installed && saved.enabled;
}

/* ------------------------------------------------------------------ generation */

function abortError(): Error {
  return new DOMException("The answer was stopped.", "AbortError");
}

let queue: Promise<unknown> = Promise.resolve();

export interface BrowserGenerateOptions {
  system: string;
  prompt: string;
  maxNewTokens: number;
  /** Called with each new piece of text as the model writes. */
  onText?: (piece: string) => void;
  signal?: AbortSignal;
}

/** Writes an answer with the model in this browser. Generations run one at a time. */
export function generateInBrowser(options: BrowserGenerateOptions): Promise<string> {
  const run = queue.then(() => runGeneration(options));
  queue = run.catch(() => undefined);
  return run;
}

async function runGeneration({ system, prompt, maxNewTokens, onText, signal }: BrowserGenerateOptions): Promise<string> {
  if (signal?.aborted) throw abortError();
  await ensureChecked();
  const saved = readPersisted();
  if (!saved.installed || !saved.device || !saved.dtype) {
    throw new BrowserModelMissingError("The model isn't installed in this browser.");
  }
  const target: Target = { device: saved.device, dtype: saved.dtype };
  // Never start a large download behind the user's back: the files must already be here.
  if (!sameTarget(loaded, target) && !(await weightsCached(target.dtype))) {
    writePersisted({ ...saved, installed: false });
    checking = check();
    throw new BrowserModelMissingError("The model is no longer stored in this browser. Install it again in Settings.");
  }
  await loadInWorker(target);
  if (signal?.aborted) throw abortError();

  const id = `generation-${++generationCount}`;
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => worker?.postMessage({ type: "abort", id });
    const finish = () => {
      generations.delete(id);
      signal?.removeEventListener("abort", onAbort);
    };
    generations.set(id, {
      onText,
      resolve: (text) => {
        finish();
        if (signal?.aborted) reject(abortError());
        else resolve(text);
      },
      reject: (error) => {
        finish();
        reject(error);
      },
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    getWorker().postMessage({ type: "generate", id, system, prompt, maxNewTokens });
  });
}
