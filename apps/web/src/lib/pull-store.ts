"use client";

import type { PullEvent } from "@docschat/shared";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { api, isApiError } from "./api";
import { isPullEvent, postSse } from "./sse";

/** Local-model download progress, kept outside React so it survives navigation. */
export interface PullState {
  model: string;
  phase: "pulling" | "done" | "error";
  status: string;
  /** 0..1, or null while the size is unknown. */
  progress: number | null;
  error: string | null;
}

let state: PullState | null = null;
const listeners = new Set<() => void>();
let controller: AbortController | null = null;

function set(next: PullState | null) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePullState(): PullState | null {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => null,
  );
}

function friendlyStatus(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes("manifest")) return "Getting ready…";
  if (s.startsWith("pulling") || s.includes("download")) return "Downloading…";
  if (s.includes("verifying")) return "Checking the download…";
  if (s.includes("writing") || s.includes("success")) return "Finishing up…";
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : "Working…";
}

export function startPull(client: QueryClient, model: string, onDone?: () => void, onError?: (message: string) => void) {
  if (state?.phase === "pulling") return;
  controller = new AbortController();
  set({ model, phase: "pulling", status: "Getting ready…", progress: null, error: null });
  let finished = false;
  void postSse<PullEvent>(api.system.pullUrl, {
    body: { model },
    signal: controller.signal,
    isEvent: isPullEvent,
    onEvent: (event) => {
      if (!state || state.model !== model) return;
      if (event.type === "progress") {
        const progress = event.total && event.completed !== null ? Math.min(1, event.completed / event.total) : null;
        set({ ...state, status: friendlyStatus(event.status), progress: progress ?? state.progress });
      } else if (event.type === "done") {
        finished = true;
        set({ ...state, phase: "done", status: "Installed", progress: 1 });
        void client.invalidateQueries({ queryKey: ["system-status"] });
        onDone?.();
      } else {
        finished = true;
        set({ ...state, phase: "error", error: event.message });
        onError?.(event.message);
      }
    },
  })
    .then(() => {
      if (!finished && state?.model === model) {
        const message = "The download stopped before it finished. Try again.";
        set({ ...state, phase: "error", error: message });
        onError?.(message);
      }
    })
    .catch((err: unknown) => {
      if (isApiError(err) && err.code === "aborted") return;
      const message = isApiError(err) ? err.message : "The download failed. Try again.";
      if (state?.model === model) set({ ...state, phase: "error", error: message });
      onError?.(message);
    });
}

export function clearPull() {
  controller?.abort();
  controller = null;
  set(null);
}
