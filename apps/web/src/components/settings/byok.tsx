"use client";

import type { AiSettingsDTO, LlmProviderId, ProviderKeyDTO } from "@docschat/shared";
import { ArrowDown, ArrowUp, ChevronDown, CircleCheck, CircleExclamationPoint, Eye, EyeOff, KeyRound } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Combobox } from "@/components/ui/combobox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "@/lib/api";
import { PROVIDER_NAMES } from "@/lib/format";
import {
  useAiSettings,
  useRemoveProviderKey,
  useSaveProviderKey,
  useSetProviderOrder,
  useTestProviderKey,
} from "@/lib/queries";
import { cn } from "@/lib/utils";

const FRIENDLY_NAMES: Record<ProviderKeyDTO["provider"], string> = {
  anthropic: "Claude",
  openai: "OpenAI",
  xai: "Grok",
  groq: "Groq",
};

export function AdvancedKeys() {
  const [open, setOpen] = useState(false);
  return (
    <Card>
      <Collapsible.Root open={open} onOpenChange={setOpen}>
        <Collapsible.Trigger className="flex w-full items-center gap-4 rounded-3xl p-6 text-left sm:p-7">
          <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-ink-100 text-ink-600">
            <KeyRound className="size-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[15px] font-bold text-ink-900">Advanced: use your own API keys</span>
            <span className="mt-0.5 block text-sm text-ink-500">
              Optional. Connect your own Claude, OpenAI, Grok or Groq account and choose the order they&apos;re tried in.
            </span>
          </span>
          <ChevronDown
            className={cn("size-5 shrink-0 text-ink-400 transition-transform duration-300", open && "rotate-180")}
            aria-hidden
          />
        </Collapsible.Trigger>
        <Collapsible.Content className="overflow-hidden data-[state=closed]:animate-collapse-up data-[state=open]:animate-collapse-down">
          <div className="space-y-6 border-t border-ink-100 p-6 sm:p-7">
            <AdvancedKeysBody />
          </div>
        </Collapsible.Content>
      </Collapsible.Root>
    </Card>
  );
}

function AdvancedKeysBody() {
  const settings = useAiSettings();
  if (settings.isPending) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-40 rounded-3xl" />
        <Skeleton className="h-40 rounded-3xl" />
      </div>
    );
  }
  if (settings.isError) {
    return (
      <div className="flex items-center gap-3 text-sm text-ink-600">
        {errorMessage(settings.error, "We couldn't load your AI settings.")}
        <Button size="sm" variant="secondary" onClick={() => void settings.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  const data = settings.data;
  return (
    <>
      {!data.byokEnabled ? (
        <p className="rounded-2xl bg-amber-50/80 px-4 py-3 text-sm leading-relaxed text-amber-900">
          Using your own keys is turned off on this server because it has no encryption key set up. Ask your administrator
          to set <span className="font-mono text-[13px]">APP_ENCRYPTION_KEY</span>.
        </p>
      ) : (
        <p className="text-sm leading-relaxed text-ink-500">
          Keys are encrypted and never shown again; we only display the last 4 characters. A model you pick here only
          applies when your own key is used.
        </p>
      )}
      <div className="space-y-4">
        {data.providers.map((provider) => (
          <ProviderKeyRow key={provider.provider} provider={provider} disabled={!data.byokEnabled} />
        ))}
      </div>
      <ProviderOrder settings={data} />
    </>
  );
}

function ProviderKeyRow({ provider, disabled }: { provider: ProviderKeyDTO; disabled: boolean }) {
  const name = FRIENDLY_NAMES[provider.provider];
  const [key, setKey] = useState("");
  const [model, setModel] = useState(provider.model ?? "");
  const [showKey, setShowKey] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const save = useSaveProviderKey();
  const test = useTestProviderKey();
  const remove = useRemoveProviderKey();

  const trimmedKey = key.trim();
  const modelValue = model.trim() || null;
  const modelChanged = modelValue !== (provider.model ?? null);
  const canSave = !disabled && (trimmedKey.length > 0 || (provider.hasUserKey && modelChanged));

  const onTest = () => {
    setResult(null);
    test.mutate(
      { provider: provider.provider, body: { ...(trimmedKey ? { apiKey: trimmedKey } : {}), model: modelValue } },
      {
        onSuccess: (res) => setResult({ ok: res.ok, message: res.message }),
        onError: (err) => setResult({ ok: false, message: errorMessage(err) }),
      },
    );
  };

  const onSave = () => {
    setResult(null);
    save.mutate(
      { provider: provider.provider, body: { ...(trimmedKey ? { apiKey: trimmedKey } : {}), model: modelValue } },
      {
        onSuccess: (saved) => {
          setKey("");
          setShowKey(false);
          setModel(saved.model ?? "");
          toast.success(`${name} key saved`, { description: "It works and will be used for your answers." });
        },
        onError: (err) => setResult({ ok: false, message: errorMessage(err) }),
      },
    );
  };

  const status = provider.hasUserKey ? (
    <Badge tone="brand" dot>
      Your key {provider.last4 ? `…${provider.last4.replace(/^…/, "")}` : ""}
    </Badge>
  ) : provider.serverKeyAvailable ? (
    <Badge tone="neutral">Using the server&apos;s key</Badge>
  ) : (
    <Badge tone="neutral">Not set up</Badge>
  );

  return (
    <div className="rounded-3xl border border-ink-100 bg-white/80 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[15px] font-bold text-ink-900">{provider.label}</h3>
        {status}
      </div>
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <Field
          label="API key"
          hint={provider.hasUserKey ? "Leave empty to keep your saved key." : `Paste a key from your ${name} account.`}
        >
          {(p) => (
            <div className="relative">
              <Input
                {...p}
                type={showKey ? "text" : "password"}
                value={key}
                onChange={(e) => {
                  setKey(e.target.value);
                  setResult(null);
                }}
                placeholder={provider.hasUserKey ? `Saved key …${(provider.last4 ?? "").replace(/^…/, "")}` : "Paste your key"}
                autoComplete="off"
                spellCheck={false}
                disabled={disabled}
                maxLength={512}
                className="pr-12 font-mono text-[13.5px]"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                disabled={disabled}
                aria-label={showKey ? "Hide key" : "Show key"}
                aria-pressed={showKey}
                className="absolute right-1.5 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-full text-ink-400 hover:bg-ink-100 hover:text-ink-700"
              >
                {showKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </div>
          )}
        </Field>
        <Field label="Model" hint={`Pick one or type any model name. Default: ${provider.defaultModel}`}>
          {(p) => (
            <Combobox
              id={p.id}
              aria-describedby={p["aria-describedby"]}
              value={model}
              onChange={(v) => {
                setModel(v);
                setResult(null);
              }}
              options={provider.suggestedModels}
              placeholder={provider.defaultModel}
              disabled={disabled}
            />
          )}
        </Field>
      </div>
      {result ? (
        <p
          role="status"
          className={cn(
            "mt-4 flex items-start gap-2 rounded-2xl px-3.5 py-2.5 text-sm",
            result.ok ? "bg-emerald-50 text-emerald-800" : "bg-rose-50 text-rose-800",
          )}
        >
          {result.ok ? <CircleCheck className="mt-0.5 size-4 shrink-0" /> : <CircleExclamationPoint className="mt-0.5 size-4 shrink-0" />}
          {result.message}
        </p>
      ) : null}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={onTest}
          loading={test.isPending}
          disabled={disabled || (!trimmedKey && !provider.hasUserKey && !provider.serverKeyAvailable)}
        >
          Test
        </Button>
        <Button size="sm" onClick={onSave} loading={save.isPending} disabled={!canSave}>
          Save
        </Button>
        {provider.hasUserKey ? (
          <Button variant="danger-soft" size="sm" className="ml-auto" onClick={() => setConfirmRemove(true)}>
            Remove my key
          </Button>
        ) : null}
      </div>
      <Dialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove your {name} key?</DialogTitle>
            <DialogDescription>
              We&apos;ll delete it from this server. {provider.serverKeyAvailable ? "Answers will use the server's key instead." : `${name} won't be used until a key is added again.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setConfirmRemove(false)}>
              Keep it
            </Button>
            <Button
              variant="danger"
              loading={remove.isPending}
              onClick={() =>
                remove.mutate(provider.provider, {
                  onSuccess: () => {
                    setConfirmRemove(false);
                    setModel("");
                    toast.success(`${name} key removed`);
                  },
                  onError: (err) => toast.error("Couldn't remove the key", { description: errorMessage(err) }),
                })
              }
            >
              Remove key
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ProviderOrder({ settings }: { settings: AiSettingsDTO }) {
  const setOrder = useSetProviderOrder();
  const order = settings.order;

  const move = (index: number, delta: -1 | 1) => {
    const next = [...order];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setOrder.mutate(next, {
      onError: (err) => toast.error("Couldn't change the order", { description: errorMessage(err) }),
    });
  };

  return (
    <div>
      <h3 className="text-[15px] font-bold text-ink-900">Order to try</h3>
      <p className="mt-1 text-sm text-ink-500">
        The first available engine answers. If it fails, the next one takes over automatically.
      </p>
      <ol className="mt-4 space-y-2">
        {order.map((id: LlmProviderId, index) => (
          <li
            key={id}
            className="flex items-center gap-3 rounded-2xl border border-ink-100 bg-white/80 py-2 pl-4 pr-2"
          >
            <span className="grid size-7 place-items-center rounded-full bg-brand-50 text-xs font-bold text-brand-700">
              {index + 1}
            </span>
            <span className="flex-1 text-sm font-semibold text-ink-800">{PROVIDER_NAMES[id]}</span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Move ${PROVIDER_NAMES[id]} up`}
              disabled={index === 0 || setOrder.isPending}
              onClick={() => move(index, -1)}
            >
              <ArrowUp />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Move ${PROVIDER_NAMES[id]} down`}
              disabled={index === order.length - 1 || setOrder.isPending}
              onClick={() => move(index, 1)}
            >
              <ArrowDown />
            </Button>
          </li>
        ))}
        <li className="flex items-center gap-3 rounded-2xl border border-dashed border-ink-200 py-2.5 pl-4 pr-2 text-sm text-ink-500">
          <span className="grid size-7 place-items-center rounded-full bg-sky-50 text-xs font-bold text-sky-700">
            {order.length + 1}
          </span>
          Passages only, always last, so you&apos;re never left without an answer
        </li>
      </ol>
    </div>
  );
}
