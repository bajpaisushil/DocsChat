"use client";

import { Download, Laptop, RotateCcw, Trash } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ProgressBar } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  installBrowserModel,
  removeBrowserModel,
  setBrowserModelEnabled,
  useBrowserModel,
  type BrowserDevice,
} from "@/lib/browser-llm";
import { formatBytes, formatPercent } from "@/lib/format";

function modeLine(device: BrowserDevice | null): string | null {
  if (device === "webgpu") return "Runs on your graphics chip (fast).";
  if (device === "wasm") {
    return "Runs on your processor: slow (a minute or two per answer) and it needs about 3 GB of free memory. On a processor its answers often fail the check, so you may still get passages.";
  }
  return null;
}

async function install() {
  const ok = await installBrowserModel();
  if (ok) {
    toast.success("The AI model is installed in this browser", {
      description: "It answers from your documents when no other AI model can.",
    });
  }
}

/** The optional AI model that runs inside the user's own browser. */
export function BrowserModelCard() {
  const { state, enabled, device, thisTabOnly } = useBrowserModel();
  const [removing, setRemoving] = useState(false);
  const mode = modeLine(device);

  const remove = async () => {
    setRemoving(true);
    try {
      await removeBrowserModel();
      toast.success("The AI model was removed from this browser");
    } finally {
      setRemoving(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <Laptop className="size-5 text-brand-500" /> AI model in your browser
          {state.status === "ready" ? (
            <Badge tone="success" dot>
              Ready
            </Badge>
          ) : null}
        </CardTitle>
        <CardDescription>
          Optional. Download a small AI model (about 470 MB) into this browser. When no other AI model can answer, it
          picks the sentences that answer your question from the passages found in your documents, on your own device.
          It may only quote: every sentence is checked against your documents, and if one doesn&apos;t match you get
          the passages as before. Nothing is sent to a cloud AI for that.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {state.status === "checking" ? (
          <Skeleton className="h-10 w-56 rounded-full" />
        ) : state.status === "unsupported" ? (
          <p className="rounded-2xl bg-ink-50 px-4 py-3 text-sm leading-relaxed text-ink-600">{state.reason}</p>
        ) : state.status === "downloading" ? (
          <div>
            <ProgressBar value={state.progress} label="Downloading the AI model" />
            <p className="mt-1.5 flex flex-wrap justify-between gap-x-3 text-xs text-ink-500" aria-live="polite">
              <span>
                {state.progress !== null && state.progress >= 1
                  ? "Getting it ready…"
                  : "Downloading… keep this tab open."}
              </span>
              {state.progress !== null ? (
                <span className="tabular-nums">
                  {formatPercent(state.progress)} · {formatBytes(state.loadedBytes)} of {formatBytes(state.totalBytes)}
                </span>
              ) : null}
            </p>
          </div>
        ) : state.status === "error" ? (
          <div className="flex flex-wrap items-center gap-3 rounded-xl bg-rose-50 px-3 py-2.5 text-sm text-rose-800" role="alert">
            <span className="flex-1">{state.message}</span>
            <Button size="sm" variant="secondary" onClick={() => void install()}>
              <RotateCcw /> Try again
            </Button>
          </div>
        ) : state.status === "ready" ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-2xl border border-ink-100 bg-white/80 p-4">
            <label htmlFor="browser-model-switch" className="min-w-0 flex-1 text-sm font-semibold text-ink-900">
              Use it when no other AI model can answer
            </label>
            <Switch id="browser-model-switch" checked={enabled} onCheckedChange={setBrowserModelEnabled} />
            <Button size="sm" variant="ghost" loading={removing} onClick={() => void remove()}>
              <Trash /> Remove
            </Button>
          </div>
        ) : (
          <Button onClick={() => void install()}>
            <Download /> Install in this browser
          </Button>
        )}
        {state.status === "ready" && thisTabOnly ? (
          <p className="rounded-2xl bg-amber-50 px-4 py-3 text-sm leading-relaxed text-amber-900">
            It works in this tab. This browser didn&apos;t keep the model&apos;s files, though, so after a reload you
            would install it again. That usually means a private window or little free disk space.
          </p>
        ) : null}
        {mode && state.status !== "unsupported" ? <p className="text-xs text-ink-500">{mode}</p> : null}
      </CardContent>
    </Card>
  );
}
