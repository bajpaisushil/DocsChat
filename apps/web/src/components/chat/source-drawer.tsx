"use client";

import type { CitationDTO } from "@docschat/shared";
import { ExternalLink, FileText, FileClock, Table2 } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { buttonClasses } from "@/components/ui/button";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { pageRange } from "@/lib/format";
import { PassageMarkdown } from "./markdown";

/** Right-side drawer with the full cited passage and a link to the original file. */
export function SourceDrawer({ citation, onClose }: { citation: CitationDTO | null; onClose: () => void }) {
  return (
    <Sheet open={citation !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <SheetContent side="right">{citation ? <SourceDetails citation={citation} onClose={onClose} /> : null}</SheetContent>
    </Sheet>
  );
}

function SourceDetails({ citation, onClose }: { citation: CitationDTO; onClose: () => void }) {
  const pages = pageRange(citation.pageStart, citation.pageEnd);
  const canOpen = citation.documentId && citation.versionId;
  return (
    <>
      <SheetHeader>
        <div className="flex items-center gap-2">
          <span className="grid size-7 place-items-center rounded-full bg-brand-gradient text-xs font-bold text-white shadow-glow-sm">
            {citation.marker}
          </span>
          <span className="text-xs font-bold uppercase tracking-[0.08em] text-ink-400">Source</span>
        </div>
        <SheetTitle className="mt-3 text-xl font-bold leading-snug tracking-tight text-ink-900">
          {citation.documentTitle}
        </SheetTitle>
        <SheetDescription className="mt-1.5 flex flex-wrap items-center gap-2 text-sm text-ink-500">
          <span>Version {citation.versionNumber}</span>
          {pages ? <span aria-hidden>·</span> : null}
          {pages ? <span>{pages}</span> : null}
          <span aria-hidden>·</span>
          <span className="inline-flex items-center gap-1">
            {citation.kind === "table" ? <Table2 className="size-3.5" /> : <FileText className="size-3.5" />}
            {citation.kind === "table" ? "Table" : "Text"}
          </span>
        </SheetDescription>
        {!citation.isCurrentVersion ? (
          <Badge tone="warning" className="mt-3">
            <FileClock /> Outdated version: the document has been updated since
          </Badge>
        ) : null}
      </SheetHeader>
      <SheetBody>
        {citation.sectionPath ? (
          <p className="mb-3 text-[13px] font-semibold text-brand-700">{citation.sectionPath}</p>
        ) : null}
        <div className="rounded-3xl border border-ink-100 bg-ink-50/60 p-5">
          <PassageMarkdown text={citation.snippet} />
        </div>
        <p className="mt-4 text-xs leading-relaxed text-ink-400">
          This is the exact passage the answer was based on. Formatting may differ slightly from the original file.
        </p>
      </SheetBody>
      <div className="flex shrink-0 flex-wrap gap-2.5 border-t border-ink-100/80 px-6 py-4">
        {canOpen ? (
          <a
            href={api.documents.fileUrl(citation.documentId ?? "", citation.versionId ?? "", citation.pageStart)}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonClasses({ size: "md" })}
          >
            <ExternalLink /> Open original
          </a>
        ) : (
          <p className="text-sm text-ink-500">The original file is no longer available.</p>
        )}
        {citation.documentId ? (
          <Link
            href={`/documents?doc=${encodeURIComponent(citation.documentId)}`}
            onClick={onClose}
            className={buttonClasses({ variant: "secondary", size: "md" })}
          >
            Document details
          </Link>
        ) : null}
      </div>
    </>
  );
}
