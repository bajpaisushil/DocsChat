"use client";

import type { LocalModelOption, ProviderStatusDTO, SystemStatusDTO, UserDTO } from "@docschat/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Bot, Cpu, Download, HardDrive, LockKeyhole, Quote, RotateCcw, Sparkles, Zap } from "lucide-react";
import { toast } from "sonner";
import { Badge, StatusDot, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ProgressBar } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { errorMessage } from "@/lib/api";
import { formatPercent, PROVIDER_STATE_LABELS } from "@/lib/format";
import { clearPull, startPull, usePullState } from "@/lib/pull-store";
import { useSetActiveLocalModel, useUpdateMe } from "@/lib/queries";
import { cn } from "@/lib/utils";

const ROLE_LABELS: Record<ProviderStatusDTO["role"], string> = {
  primary: "Main",
  backup: "Backup",
  local: "On this server",
  last_resort: "Always available",
};

const STATE_TONES: Record<ProviderStatusDTO["state"], BadgeTone> = {
  ready: "success",
  not_configured: "neutral",
  unavailable: "danger",
  cooling_down: "warning",
  disabled_by_privacy: "neutral",
};

function ProviderIcon({ id }: { id: ProviderStatusDTO["id"] }) {
  const icon =
    id === "ollama" ? <HardDrive /> : id === "extractive" ? <Quote /> : id === "anthropic" ? <Sparkles /> : id === "openai" ? <Zap /> : <Bot />;
  return (
    <span
      className={cn(
        "grid size-10 shrink-0 place-items-center rounded-2xl [&_svg]:size-[18px]",
        id === "extractive" ? "bg-sky-50 text-sky-600" : id === "ollama" ? "bg-emerald-50 text-emerald-600" : "bg-brand-50 text-brand-600",
      )}
      aria-hidden
    >
      {icon}
    </span>
  );
}

export function EngineCard({ status }: { status: SystemStatusDTO }) {
  const readyCount = status.providers.filter((p) => p.state === "ready" && p.id !== "extractive").length;
  return (
    <Card>
      <CardHeader>
        <CardTitle>AI engine</CardTitle>
        <CardDescription>
          Answers come from the first engine in this list that&apos;s available. If one is down, the next one takes over.
          If none respond, you still get the most relevant passages from your documents.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div
          className={cn(
            "mb-4 flex items-center gap-3 rounded-2xl px-4 py-3 text-sm font-medium",
            readyCount > 0 ? "bg-emerald-50/80 text-emerald-800" : "bg-amber-50/80 text-amber-900",
          )}
        >
          <StatusDot tone={readyCount > 0 ? "success" : "warning"} />
          {readyCount > 0
            ? `${readyCount} AI ${readyCount === 1 ? "engine is" : "engines are"} ready to answer.`
            : "No AI engine is ready right now. Answers will show the most relevant passages instead."}
        </div>
        <ol className="space-y-2.5">
          {status.providers.map((provider, index) => (
            <li
              key={`${provider.id}-${index}`}
              className="flex items-center gap-3.5 rounded-2xl border border-ink-100 bg-white/80 px-4 py-3"
            >
              <ProviderIcon id={provider.id} />
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[15px] font-semibold text-ink-900">
                  {provider.label}
                  <span className="rounded-full bg-ink-100 px-2 py-0.5 text-[11px] font-semibold text-ink-500">
                    {ROLE_LABELS[provider.role]}
                  </span>
                  {provider.keySource ? (
                    <span
                      className={cn(
                        "rounded-full px-2 py-0.5 text-[11px] font-semibold",
                        provider.keySource === "user" ? "bg-brand-50 text-brand-700" : "bg-ink-50 text-ink-500",
                      )}
                    >
                      {provider.keySource === "user" ? "Your key" : "Server key"}
                    </span>
                  ) : null}
                </p>
                <p className="mt-0.5 truncate text-xs text-ink-500">
                  {provider.detail ?? (provider.id === "extractive" ? "Shows the best passages when no AI can answer" : provider.model)}
                </p>
              </div>
              <Badge tone={STATE_TONES[provider.state]} dot className="max-sm:hidden">
                {PROVIDER_STATE_LABELS[provider.state]}
              </Badge>
              <StatusDot tone={STATE_TONES[provider.state]} label={PROVIDER_STATE_LABELS[provider.state]} className="sm:hidden" />
            </li>
          ))}
        </ol>
        <p className="mt-4 flex items-center gap-2 text-xs text-ink-500">
          <StatusDot tone={status.embeddings.ready ? "success" : "warning"} />
          Document search runs privately on this server{status.embeddings.ready ? " and is ready." : " and is warming up."}
          {status.ocr.enabled ? " Scanned pages are read with OCR." : ""}
        </p>
      </CardContent>
    </Card>
  );
}

export function LocalModelCard({ status }: { status: SystemStatusDTO }) {
  const client = useQueryClient();
  const pull = usePullState();
  const setActive = useSetActiveLocalModel();
  const local = status.localLlm;

  // A deployment that cannot run a local model (e.g. serverless hosting) shows nothing about one.
  if (!local.enabled) return null;

  const installed = new Set(local.installedModels);
  const install = (option: LocalModelOption) =>
    startPull(
      client,
      option.name,
      () => toast.success(`${option.label} is installed`, { description: "Set it as active to use it for answers." }),
      (message) => toast.error(`Couldn't install ${option.label}`, { description: message }),
    );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Cpu className="size-5 text-brand-500" /> Local AI model
        </CardTitle>
        <CardDescription>
          A model that runs on this server. It&apos;s slower than the cloud engines but keeps everything private, and it
          keeps answering when the internet or cloud services are down.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!local.reachable ? (
          <div className="rounded-2xl bg-amber-50/80 px-4 py-3 text-sm leading-relaxed text-amber-900">
            We can&apos;t reach the local model service right now. If you run DocsChat with Docker, make sure the{" "}
            <span className="font-semibold">ollama</span> container is running, then refresh this page.
          </div>
        ) : null}
        {local.options.map((option) => {
          const isInstalled = installed.has(option.name);
          const isActive = local.activeModel === option.name && isInstalled;
          const pulling = pull?.model === option.name ? pull : null;
          return (
            <div
              key={option.name}
              className={cn(
                "rounded-2xl border bg-white/80 p-4 transition",
                isActive ? "border-brand-200 ring-4 ring-brand-500/10" : "border-ink-100",
              )}
            >
              <div className="flex flex-wrap items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2 font-semibold text-ink-900">
                    {option.label}
                    {option.recommended ? <Badge tone="brand">Recommended</Badge> : null}
                    {isActive ? (
                      <Badge tone="success" dot>
                        In use
                      </Badge>
                    ) : isInstalled ? (
                      <Badge tone="neutral">Installed</Badge>
                    ) : null}
                  </p>
                  <p className="mt-1 text-sm leading-relaxed text-ink-500">{option.description}</p>
                  <p className="mt-1 text-xs text-ink-400">
                    Download size {option.sizeLabel} · <span className="font-mono">{option.name}</span>
                  </p>
                </div>
                <div className="shrink-0">
                  {isActive ? null : isInstalled ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={setActive.isPending && setActive.variables === option.name}
                      onClick={() =>
                        setActive.mutate(option.name, {
                          onSuccess: () => toast.success(`${option.label} is now the local model`),
                          onError: (err) => toast.error("Couldn't switch models", { description: errorMessage(err) }),
                        })
                      }
                    >
                      Use this model
                    </Button>
                  ) : local.allowInstall ? (
                    <Button
                      size="sm"
                      disabled={!local.reachable || pull?.phase === "pulling"}
                      onClick={() => install(option)}
                    >
                      <Download /> Install
                    </Button>
                  ) : null}
                </div>
              </div>
              {pulling && pulling.phase !== "done" ? (
                <div className="mt-4">
                  {pulling.phase === "error" ? (
                    <div className="flex flex-wrap items-center gap-3 rounded-xl bg-rose-50 px-3 py-2.5 text-sm text-rose-800">
                      <span className="flex-1">{pulling.error}</span>
                      <Button size="sm" variant="secondary" onClick={() => install(option)}>
                        <RotateCcw /> Try again
                      </Button>
                      <Button size="sm" variant="ghost" onClick={clearPull}>
                        Dismiss
                      </Button>
                    </div>
                  ) : (
                    <>
                      <ProgressBar value={pulling.progress} label={`Downloading ${option.label}`} />
                      <p className="mt-1.5 flex justify-between text-xs text-ink-500">
                        <span>{pulling.status}</span>
                        {pulling.progress !== null ? <span className="tabular-nums">{formatPercent(pulling.progress)}</span> : null}
                      </p>
                    </>
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
        {!local.allowInstall ? (
          <p className="text-xs text-ink-500">Installing new models is turned off by the administrator.</p>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function PrivacyCard({ user, status }: { user: UserDTO; status: SystemStatusDTO | undefined }) {
  const update = useUpdateMe();
  const localOnly = user.privacyMode === "local_only";
  const local = status?.localLlm;
  const hasLocalModel = !!local && local.enabled && local.reachable && local.installedModels.includes(local.activeModel);
  // Where no local model can run, the mode still keeps text away from cloud AI: answers are passages.
  const noLocalModelHere = local?.enabled === false;

  return (
    <Card>
      <CardContent className="flex items-start gap-4">
        <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-brand-50 text-brand-600">
          <LockKeyhole className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <label htmlFor="privacy-switch" className="block text-[15px] font-bold text-ink-900">
            Local-only mode
          </label>
          <p id="privacy-help" className="mt-1 text-sm leading-relaxed text-ink-500">
            {noLocalModelHere
              ? "Never send document text to cloud AI. Answers are then written by the model in your browser, if you installed one, or shown as the most relevant passages from your documents."
              : "Never send document text to cloud AI. Answers come from the local model on this server or the model in your browser, or as passages only."}
          </p>
          {localOnly && !hasLocalModel && !noLocalModelHere ? (
            <p className="mt-2.5 rounded-xl bg-amber-50/80 px-3 py-2 text-[13px] text-amber-900">
              No local model is ready yet, so answers will show the most relevant passages until you install one.
            </p>
          ) : null}
        </div>
        <Switch
          id="privacy-switch"
          aria-describedby="privacy-help"
          checked={localOnly}
          onCheckedChange={(checked) =>
            update.mutate(
              { privacyMode: checked ? "local_only" : "standard" },
              {
                onSuccess: () =>
                  toast.success(checked ? "Local-only mode is on" : "Local-only mode is off", {
                    description: checked
                      ? "Your document text will never be sent to cloud AI."
                      : "Cloud AI engines can be used again for better answers.",
                  }),
                onError: (err) => toast.error("Couldn't change privacy mode", { description: errorMessage(err) }),
              },
            )
          }
        />
      </CardContent>
    </Card>
  );
}
