"use client";

import type { RagSettingKey, RagSettingLimit, RagSettingsDTO, RagSettingsValues } from "@docschat/shared";
import type { UseQueryResult } from "@tanstack/react-query";
import { ChevronDown, RotateCcw, SlidersHorizontal } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useId, useState, type CSSProperties, type ReactNode, type SubmitEvent } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "@/lib/api";
import { pluralize } from "@/lib/format";
import { useRagSettings, useResetRagSettings, useSaveRagSettings } from "@/lib/queries";
import { cn } from "@/lib/utils";

interface SettingCopy {
  label: string;
  /** What people who already know RAG call it. */
  term: string;
  help: string;
}

const COPY: Record<RagSettingKey, SettingCopy> = {
  chunkTokens: {
    label: "Passage size",
    term: "chunk size",
    help: "Documents are split into passages before they are searched. Smaller passages are more precise. Larger ones keep more context together.",
  },
  chunkOverlapTokens: {
    label: "Overlap",
    term: "chunk overlap",
    help: "How much of the end of one passage is repeated at the start of the next, so a sentence that falls on a boundary is not lost.",
  },
  passagesPerAnswer: {
    label: "Passages per answer",
    term: "top k",
    help: "How many passages the AI reads for each question. More gives it more to work with. Fewer keeps answers focused and quick.",
  },
  searchDepth: {
    label: "Search depth",
    term: "rerank candidates",
    help: "How many candidate passages are compared in detail before the best ones are chosen. Higher can find more, and takes a little longer.",
  },
};

/** The two halves of the form, by when a change takes effect. */
const GROUPS: readonly { title: string; note: string; keys: readonly RagSettingKey[] }[] = [
  {
    title: "Splitting documents",
    note: "Passage size and overlap are used when a document is processed, so they apply to documents you upload from now on. A document you already have picks them up when you choose “Split again” in its details.",
    keys: ["chunkTokens", "chunkOverlapTokens"],
  },
  {
    title: "Answering questions",
    note: "These two apply from your next question.",
    keys: ["passagesPerAnswer", "searchDepth"],
  },
];

const SIZES_SAVED = "New uploads use these sizes. A document you already have picks them up when you choose “Split again” in its details.";
const NOT_ADJUSTABLE = "How strict the app is about saying “not in your documents” is not adjustable.";

const KEYS = Object.keys(COPY) as RagSettingKey[];

function sameValues(a: RagSettingsValues, b: RagSettingsValues): boolean {
  return KEYS.every((key) => a[key] === b[key]);
}

function sameSizes(a: RagSettingsValues, b: RagSettingsValues): boolean {
  return a.chunkTokens === b.chunkTokens && a.chunkOverlapTokens === b.chunkOverlapTokens;
}

/** A token is about three quarters of a word. Rounded to the nearest 5 so it reads as an estimate. */
function approxWords(tokens: number): number {
  return Math.round((tokens * 0.75) / 5) * 5;
}

function readout(key: RagSettingKey, value: number): { value: string; aside?: string } {
  switch (key) {
    case "chunkTokens":
      return { value: pluralize(value, "token"), aside: `about ${pluralize(approxWords(value), "word")}` };
    case "chunkOverlapTokens":
      return { value: pluralize(value, "token") };
    case "passagesPerAnswer":
      return { value: pluralize(value, "passage") };
    case "searchDepth":
      return { value: pluralize(value, "candidate") };
  }
}

/** The most overlap a passage size leaves room for, on one of the slider's steps. */
function overlapCap(chunkTokens: number, settings: RagSettingsDTO): number {
  const { min, max, step } = settings.limits.chunkOverlapTokens;
  const room = Math.min(max, Math.floor(chunkTokens * settings.maxOverlapShare));
  return Math.max(min, min + Math.floor((room - min) / step) * step);
}

function overlapRule(share: number): string {
  return share === 0.5 ? "at most half the passage size" : `at most ${Math.round(share * 100)}% of the passage size`;
}

export function SearchSettings() {
  const [open, setOpen] = useState(false);
  const settings = useRagSettings();
  return (
    <Card>
      <Collapsible.Root open={open} onOpenChange={setOpen}>
        <Collapsible.Trigger className="flex w-full items-center gap-4 rounded-3xl p-6 text-left sm:p-7">
          <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-ink-100 text-ink-600">
            <SlidersHorizontal className="size-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <span className="text-[15px] font-bold text-ink-900">Advanced: search settings</span>
              <StatusHint settings={settings} />
            </span>
            <span className="mt-0.5 block text-sm text-ink-500">
              Optional. Change how your documents are split and searched. The defaults suit most documents.
            </span>
          </span>
          <ChevronDown
            className={cn("size-5 shrink-0 text-ink-400 transition-transform duration-300", open && "rotate-180")}
            aria-hidden
          />
        </Collapsible.Trigger>
        <Collapsible.Content className="overflow-hidden data-[state=closed]:animate-collapse-up data-[state=open]:animate-collapse-down">
          <div className="border-t border-ink-100 p-6 sm:p-7">
            <SearchSettingsBody settings={settings} />
          </div>
        </Collapsible.Content>
      </Collapsible.Root>
    </Card>
  );
}

/** "Default" or "Custom" at a glance. Every state is the same width, so the header never reflows. */
function StatusHint({ settings }: { settings: UseQueryResult<RagSettingsDTO> }) {
  const size = "min-w-[4.25rem] justify-center";
  if (settings.data) {
    return (
      <Badge tone={settings.data.customized ? "brand" : "neutral"} className={size}>
        {settings.data.customized ? "Custom" : "Default"}
      </Badge>
    );
  }
  if (settings.isError) {
    return (
      <Badge tone="warning" className={size}>
        Couldn&apos;t load
      </Badge>
    );
  }
  return (
    <Badge aria-hidden className={cn(size, "animate-pulse text-transparent")}>
      Default
    </Badge>
  );
}

function SearchSettingsBody({ settings }: { settings: UseQueryResult<RagSettingsDTO> }) {
  // Loaded values stay on screen even if a later background refresh fails.
  if (settings.data) return <SearchSettingsForm settings={settings.data} />;
  if (settings.isPending) return <SearchSettingsSkeleton />;
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm text-ink-600">
      <p className="min-w-0 flex-1 basis-56">
        {errorMessage(settings.error, "We couldn't load your search settings.")}
      </p>
      <Button size="sm" variant="secondary" loading={settings.isFetching} onClick={() => void settings.refetch()}>
        {settings.isFetching ? null : <RotateCcw />} Try again
      </Button>
    </div>
  );
}

function SearchSettingsForm({ settings }: { settings: RagSettingsDTO }) {
  // Edits sit on top of the saved values; null means nothing has been touched.
  const [draft, setDraft] = useState<RagSettingsValues | null>(null);
  const save = useSaveRagSettings();
  const reset = useResetRagSettings();

  const saved = settings.values;
  const values = draft ?? saved;
  const busy = save.isPending || reset.isPending;
  const dirty = !sameValues(values, saved);
  const canReset = settings.customized || !sameValues(values, settings.defaults);
  const overlapMax = overlapCap(values.chunkTokens, settings);
  const overlapNarrowed = overlapMax < settings.limits.chunkOverlapTokens.max;

  const change = (key: RagSettingKey, value: number) => {
    const next: RagSettingsValues = { ...values, [key]: value };
    // A smaller passage leaves less room for overlap, so the overlap comes down with it.
    if (key === "chunkTokens") {
      next.chunkOverlapTokens = Math.min(next.chunkOverlapTokens, overlapCap(value, settings));
    }
    setDraft(next);
  };

  const onSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!dirty || busy) return;
    save.mutate(values, {
      onSuccess: (result) => {
        setDraft(null);
        toast.success("Search settings saved.", {
          description: sameSizes(result.values, saved) ? "They apply from your next question." : SIZES_SAVED,
        });
      },
      onError: (err) => toast.error("Couldn't save your search settings", { description: errorMessage(err) }),
    });
  };

  const onReset = () => {
    reset.mutate(undefined, {
      onSuccess: () => {
        setDraft(null);
        toast.success("Back to the default search settings.", {
          description: sameSizes(settings.defaults, saved) ? undefined : SIZES_SAVED,
        });
      },
      onError: (err) => toast.error("Couldn't reset your search settings", { description: errorMessage(err) }),
    });
  };

  return (
    <form aria-label="Search settings" onSubmit={onSubmit} className="space-y-5">
      {GROUPS.map((group) => (
        <SettingGroup key={group.title} title={group.title} note={group.note}>
          {group.keys.map((key) => {
            const narrowed = key === "chunkOverlapTokens";
            return (
              <SettingSlider
                key={key}
                name={key}
                value={values[key]}
                limit={settings.limits[key]}
                max={narrowed ? overlapMax : undefined}
                maxNote={narrowed && overlapNarrowed ? overlapRule(settings.maxOverlapShare) : undefined}
                disabled={busy}
                onChange={(value) => change(key, value)}
              />
            );
          })}
        </SettingGroup>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!dirty || reset.isPending} loading={save.isPending}>
          Save changes
        </Button>
        {canReset ? (
          <Button variant="secondary" size="sm" disabled={save.isPending} loading={reset.isPending} onClick={onReset}>
            Reset to defaults
          </Button>
        ) : null}
      </div>
      <p className="text-xs leading-relaxed text-ink-500">{NOT_ADJUSTABLE}</p>
    </form>
  );
}

/** The form's own layout with placeholders where the values go, so nothing moves when they arrive. */
function SearchSettingsSkeleton() {
  return (
    <div aria-busy="true" className="space-y-5">
      {GROUPS.map((group) => (
        <SettingGroup key={group.title} title={group.title} note={group.note}>
          {group.keys.map((key) => (
            <SettingRow
              key={key}
              name={key}
              value={<Skeleton className="h-4 w-24 rounded-full" />}
              control={<Skeleton className="h-2 w-full rounded-full" />}
              scale={
                <>
                  <Skeleton className="h-3 w-6 rounded-full" />
                  <Skeleton className="h-3 w-8 rounded-full" />
                </>
              }
            />
          ))}
        </SettingGroup>
      ))}
      <Skeleton className="h-8 w-32 rounded-full" />
      <p className="text-xs leading-relaxed text-ink-500">{NOT_ADJUSTABLE}</p>
    </div>
  );
}

function SettingGroup({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  const id = useId();
  return (
    <div
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-note`}
      className="rounded-3xl border border-ink-100 bg-white/80 p-5"
    >
      <h3 id={`${id}-title`} className="text-[15px] font-bold text-ink-900">
        {title}
      </h3>
      <p id={`${id}-note`} className="mt-1 text-sm leading-relaxed text-ink-500">
        {note}
      </p>
      <div className="mt-5 space-y-6">{children}</div>
    </div>
  );
}

/** One setting: its name and value, the control, the ends of its range, then a line of help. */
function SettingRow({
  name,
  controlId,
  helpId,
  value,
  control,
  scale,
}: {
  name: RagSettingKey;
  /** The control the name labels. Left out while loading, when there is no control yet. */
  controlId?: string;
  helpId?: string;
  value: ReactNode;
  control: ReactNode;
  scale: ReactNode;
}) {
  const copy = COPY[name];
  const labelClass = "text-sm font-semibold text-ink-800";
  const label = (
    <>
      {copy.label} <span className="font-normal text-ink-500">({copy.term})</span>
    </>
  );
  return (
    <div>
      <div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        {controlId ? (
          <label htmlFor={controlId} className={labelClass}>
            {label}
          </label>
        ) : (
          <span className={labelClass}>{label}</span>
        )}
        <div className="flex h-5 items-center text-sm tabular-nums">{value}</div>
      </div>
      <div className="mt-3 flex h-5 items-center">{control}</div>
      <div
        aria-hidden
        className="mt-1.5 flex min-h-4 items-center justify-between gap-4 text-xs tabular-nums text-ink-500"
      >
        {scale}
      </div>
      <p id={helpId} className="mt-2 text-[13px] leading-relaxed text-ink-500">
        {copy.help}
      </p>
    </div>
  );
}

function SettingSlider({
  name,
  value,
  limit,
  max = limit.max,
  maxNote,
  disabled,
  onChange,
}: {
  name: RagSettingKey;
  value: number;
  limit: RagSettingLimit;
  /** Where the range ends when another setting narrows it. */
  max?: number;
  /** Why the range ends there, shown next to the maximum. */
  maxNote?: string;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  const maxId = `${id}-max`;
  const shown = readout(name, value);
  const span = max - limit.min;
  const fill = span > 0 ? Math.min(1, Math.max(0, (value - limit.min) / span)) : 0;
  return (
    <SettingRow
      name={name}
      controlId={id}
      helpId={helpId}
      value={
        <span>
          <span className="font-semibold text-ink-900">{shown.value}</span>
          {shown.aside ? <span className="text-ink-500">, {shown.aside}</span> : null}
        </span>
      }
      control={
        <input
          id={id}
          type="range"
          className="range-slider"
          style={{ "--range-fill": fill } as CSSProperties}
          min={limit.min}
          max={max}
          step={limit.step}
          value={value}
          disabled={disabled || span <= 0}
          aria-valuetext={shown.aside ? `${shown.value}, ${shown.aside}` : shown.value}
          aria-describedby={maxNote ? `${helpId} ${maxId}` : helpId}
          onChange={(e) => onChange(e.currentTarget.valueAsNumber)}
        />
      }
      scale={
        <>
          <span>{limit.min}</span>
          <span id={maxId} className="text-right">
            {maxNote ? `${max} (${maxNote})` : max}
          </span>
        </>
      }
    />
  );
}
