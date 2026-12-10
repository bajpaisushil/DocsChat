"use client";

import type { CitationDTO } from "@docschat/shared";
import { FileText, FileClock, Table2 } from "lucide-react";
import { useRef, useState } from "react";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/popover";
import { pageRange } from "@/lib/format";
import { cn } from "@/lib/utils";

export function citationLabel(c: CitationDTO): string {
  const pages = pageRange(c.pageStart, c.pageEnd);
  return [c.documentTitle, pages].filter(Boolean).join(", ");
}

/** Plain-text preview of a passage (markdown tables and markup flattened). */
export function snippetPreview(snippet: string, max = 280): string {
  const flat = snippet
    .replace(/^\s*\|?\s*:?-{2,}.*$/gm, "")
    .replace(/[|#>*_`]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max).trimEnd()}…` : flat;
}

/** Small round [n] chip inside answers. Hover/focus peeks at the source; click opens it. */
export function CitationChip({ citation, onOpen }: { citation: CitationDTO; onOpen: () => void }) {
  const outdated = !citation.isCurrentVersion;
  // Controlled so the peek closes as soon as the full source drawer opens (the pointer is still
  // over the chip, so an uncontrolled hover card would stay on top of the drawer).
  const [peekOpen, setPeekOpen] = useState(false);
  // A click can land before the hover delay has run out. The pending "open" would then put the
  // peek on top of the drawer, where it also swallows the first Escape. So after a click the peek
  // stays shut until the chip is hovered again or reached with the keyboard.
  const clicked = useRef(false);
  return (
    <HoverCard
      openDelay={120}
      closeDelay={80}
      open={peekOpen}
      onOpenChange={(open) => setPeekOpen(open && !clicked.current)}
    >
      <HoverCardTrigger asChild>
        <button
          type="button"
          onPointerEnter={() => {
            clicked.current = false;
          }}
          onFocus={(event) => {
            // Focus handed back by the closing drawer after a mouse click is not a request to peek.
            if (event.currentTarget.matches(":focus-visible")) clicked.current = false;
          }}
          onClick={() => {
            clicked.current = true;
            setPeekOpen(false);
            onOpen();
          }}
          data-citation={citation.marker}
          aria-label={`Source ${citation.marker}: ${citationLabel(citation)}${outdated ? " (older version)" : ""}`}
          className={cn(
            "mx-[2px] inline-flex h-[1.3rem] min-w-[1.3rem] -translate-y-[1px] items-center justify-center rounded-full px-1.5 align-middle text-[11px] font-bold leading-none",
            "transition-[background-color,color,transform,box-shadow] duration-150 hover:-translate-y-[2px] hover:shadow-glow-sm",
            outdated
              ? "bg-amber-100 text-amber-800 hover:bg-amber-500 hover:text-white"
              : "bg-brand-100 text-brand-700 hover:bg-brand-600 hover:text-white",
          )}
        >
          {citation.marker}
        </button>
      </HoverCardTrigger>
      <HoverCardContent side="top" className="w-80 max-w-[calc(100vw-1.5rem)]">
        <SourcePeek citation={citation} />
      </HoverCardContent>
    </HoverCard>
  );
}

export function SourcePeek({ citation }: { citation: CitationDTO }) {
  const pages = pageRange(citation.pageStart, citation.pageEnd);
  return (
    <div className="space-y-2.5">
      <div className="flex items-start gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-600">
          {citation.kind === "table" ? <Table2 className="size-4" /> : <FileText className="size-4" />}
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-ink-900">{citation.documentTitle}</p>
          <p className="text-xs text-ink-500">
            Version {citation.versionNumber}
            {pages ? ` · ${pages}` : ""}
          </p>
        </div>
      </div>
      {citation.sectionPath ? <p className="truncate text-xs font-medium text-ink-500">{citation.sectionPath}</p> : null}
      <p className="text-[13px] leading-relaxed text-ink-700">{snippetPreview(citation.snippet)}</p>
      {!citation.isCurrentVersion ? (
        <p className="flex items-center gap-1.5 text-xs font-semibold text-amber-700">
          <FileClock className="size-3.5" /> From an older version of this document
        </p>
      ) : null}
      <p className="text-xs text-ink-400">Click to read the whole passage</p>
    </div>
  );
}
