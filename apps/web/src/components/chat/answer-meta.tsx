"use client";

import type { AnswerStatus, CitationDTO, SentenceFlag, VerificationDTO } from "@docschat/shared";
import { BadgeCheck, ChevronDown, Info, Quote, SearchX, ShieldExclamationPoint, TriangleExclamationPoint } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useState, type ComponentType } from "react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/tooltip";
import { pageRange } from "@/lib/format";
import { cn } from "@/lib/utils";

const BADGES: Record<
  AnswerStatus,
  { label: string; tone: BadgeTone; icon: ComponentType<{ className?: string }>; help: string }
> = {
  verified: {
    label: "Verified",
    tone: "success",
    icon: BadgeCheck,
    help: "Every statement was checked against the cited passages.",
  },
  partial: {
    label: "Partially verified",
    tone: "warning",
    icon: TriangleExclamationPoint,
    help: "Most of this answer checks out, but some sentences couldn't be fully confirmed.",
  },
  unverified: {
    label: "Unverified",
    tone: "danger",
    icon: ShieldExclamationPoint,
    help: "This answer didn't come with usable sources. Double-check it in your documents.",
  },
  not_found: {
    label: "Not in your documents",
    tone: "neutral",
    icon: SearchX,
    help: "Your documents don't seem to cover this, so nothing was made up.",
  },
  passages_only: {
    label: "Passages only",
    tone: "info",
    icon: Quote,
    help: "No AI model was reachable just now, so these are the most relevant passages from your documents.",
  },
};

const FLAG_TEXT: Record<SentenceFlag, string> = {
  uncited: "No source was given for this sentence",
  invalid_citation: "It pointed to a source that doesn't exist",
  number_not_in_source: "A number here doesn't appear in the cited source",
  weak_support: "The cited source may not back this up",
};

export function AnswerBadge({ status }: { status: AnswerStatus }) {
  const badge = BADGES[status];
  const Icon = badge.icon;
  return (
    <Tooltip content={badge.help}>
      <span tabIndex={0} className="inline-flex rounded-full">
        <Badge tone={badge.tone}>
          <Icon />
          {badge.label}
        </Badge>
      </span>
    </Tooltip>
  );
}

/** Amber badge that expands into the list of sentences that failed a check. */
export function PartialVerification({ verification }: { verification: VerificationDTO }) {
  const [open, setOpen] = useState(false);
  const count = verification.flagged.length;
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="contents">
      <Collapsible.Trigger asChild>
        <button
          type="button"
          className="inline-flex rounded-full transition hover:brightness-[0.98]"
          aria-label={`Partially verified. ${count} sentence${count === 1 ? "" : "s"} to double-check. ${open ? "Hide" : "Show"} details`}
        >
          <Badge tone="warning">
            <TriangleExclamationPoint />
            Partially verified
            <span className="rounded-full bg-amber-200/70 px-1.5 text-[11px]">{count}</span>
            <ChevronDown className={cn("transition-transform duration-200", open && "rotate-180")} />
          </Badge>
        </button>
      </Collapsible.Trigger>
      <Collapsible.Content className="w-full basis-full overflow-hidden data-[state=closed]:animate-collapse-up data-[state=open]:animate-collapse-down">
        <div className="mt-2 rounded-2xl border border-amber-200/70 bg-amber-50/70 p-4">
          <p className="text-[13px] font-semibold text-amber-900">
            {count === 1 ? "One sentence" : `${count} sentences`} couldn&apos;t be fully confirmed:
          </p>
          <ul className="mt-2.5 space-y-2.5">
            {verification.flagged.map((sentence, i) => (
              <li key={i} className="rounded-xl bg-white/80 p-3 text-[13px] leading-relaxed">
                <p className="text-ink-800">“{sentence.text}”</p>
                <p className="mt-1.5 flex items-start gap-1.5 text-amber-800">
                  <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  <span>{sentence.detail || sentence.flags.map((f) => FLAG_TEXT[f]).join(". ")}</span>
                </p>
              </li>
            ))}
          </ul>
          {verification.notes.length > 0 ? (
            <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-amber-800">
              {verification.notes.map((note, i) => (
                <li key={i}>{note}</li>
              ))}
            </ul>
          ) : null}
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

/** A row of small source cards under an answer. */
export function SourceCards({
  citations,
  onOpen,
}: {
  citations: CitationDTO[];
  onOpen: (citation: CitationDTO) => void;
}) {
  if (citations.length === 0) return null;
  return (
    <div className="scrollbar-thin -mx-1 flex gap-2 overflow-x-auto px-1 pb-1 pt-0.5" role="list" aria-label="Sources">
      {citations.map((citation) => {
        const pages = pageRange(citation.pageStart, citation.pageEnd);
        return (
          <button
            key={citation.marker}
            type="button"
            role="listitem"
            onClick={() => onOpen(citation)}
            className={cn(
              "group flex w-52 shrink-0 items-center gap-2.5 rounded-2xl border bg-white/90 px-3 py-2.5 text-left shadow-soft transition",
              "hover:-translate-y-0.5 hover:border-brand-200 hover:shadow-card",
              citation.isCurrentVersion ? "border-ink-100" : "border-amber-200",
            )}
          >
            <span
              className={cn(
                "grid size-6 shrink-0 place-items-center rounded-full text-[11px] font-bold",
                citation.isCurrentVersion ? "bg-brand-100 text-brand-700" : "bg-amber-100 text-amber-800",
              )}
            >
              {citation.marker}
            </span>
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-semibold text-ink-800">{citation.documentTitle}</span>
              <span className="block truncate text-xs text-ink-500">
                {[pages, citation.isCurrentVersion ? `v${citation.versionNumber}` : `older v${citation.versionNumber}`]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
