"use client";

import type { DocumentDTO, DocumentWarning, FileKind, VersionDTO } from "@docschat/shared";
import { FileSpreadsheet, FileText, Sheet as SheetIcon, TriangleExclamationPoint, Trash } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconBubble,
} from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { formatPercent, pluralize, STAGE_LABELS } from "@/lib/format";
import { useDeleteDocument } from "@/lib/queries";
import { cn } from "@/lib/utils";

const KIND_STYLES: Record<FileKind, { className: string; label: string }> = {
  pdf: { className: "from-rose-400 to-rose-500", label: "PDF" },
  docx: { className: "from-sky-400 to-blue-500", label: "DOC" },
  xlsx: { className: "from-emerald-400 to-emerald-600", label: "XLS" },
  csv: { className: "from-teal-400 to-teal-600", label: "CSV" },
  md: { className: "from-violet-400 to-violet-600", label: "MD" },
  txt: { className: "from-slate-400 to-slate-500", label: "TXT" },
};

export function FileIcon({ kind, className }: { kind: FileKind | null | undefined; className?: string }) {
  const style = kind ? KIND_STYLES[kind] : KIND_STYLES.txt;
  const Icon = kind === "xlsx" ? FileSpreadsheet : kind === "csv" ? SheetIcon : FileText;
  return (
    <span
      className={cn(
        "relative grid size-11 shrink-0 place-items-center rounded-2xl bg-gradient-to-br text-white shadow-soft",
        style.className,
        className,
      )}
      aria-hidden
    >
      <Icon className="size-5" />
      <span className="absolute -bottom-1.5 left-1/2 -translate-x-1/2 rounded-full bg-white px-1.5 text-[9px] font-extrabold tracking-wide text-ink-600 shadow-soft">
        {style.label}
      </span>
    </span>
  );
}

/** Status pill for a version, in plain words. */
export function VersionStatus({ version, compact = false }: { version: VersionDTO; compact?: boolean }) {
  switch (version.status) {
    case "ready":
      return (
        <Badge tone="success" dot>
          Ready
        </Badge>
      );
    case "uploading":
      return (
        <Badge tone="info" dot pulse>
          Uploading
        </Badge>
      );
    case "queued":
      return (
        <Badge tone="neutral" dot pulse>
          {compact ? "Queued" : "Waiting to start"}
        </Badge>
      );
    case "processing":
      return (
        <Badge tone="brand" dot pulse>
          {compact ? "Processing" : version.stage ? STAGE_LABELS[version.stage] : "Processing"}
          {!compact ? ` · ${formatPercent(version.progress)}` : ""}
        </Badge>
      );
    case "failed":
      return (
        <Badge tone="danger" dot>
          Couldn&apos;t process
        </Badge>
      );
    case "superseded":
      return <Badge tone="neutral">Older version</Badge>;
  }
}

/** Warnings worth the user's attention (the table count is just informational). */
export function attentionWarnings(version: VersionDTO | null | undefined): DocumentWarning[] {
  return (version?.warnings ?? []).filter((w) => w.code !== "tables_detected");
}

export function WarningsHint({ warnings }: { warnings: DocumentWarning[] }) {
  if (warnings.length === 0) return null;
  return (
    <Tooltip
      content={
        <ul className="space-y-1">
          {warnings.map((w, i) => (
            <li key={i}>{w.message}</li>
          ))}
        </ul>
      }
    >
      <button
        type="button"
        className="relative z-10 inline-flex h-6 items-center gap-1 rounded-full bg-amber-50 px-2 text-xs font-semibold text-amber-800 ring-1 ring-inset ring-amber-200/80"
        aria-label={`${pluralize(warnings.length, "note")} about this document: ${warnings.map((w) => w.message).join(" ")}`}
      >
        <TriangleExclamationPoint className="size-3.5" />
        {warnings.length}
      </button>
    </Tooltip>
  );
}

/** Confirmation that says exactly what deleting a document removes. */
export function DeleteDocumentDialog({
  document,
  open,
  onOpenChange,
  onDeleted,
}: {
  document: DocumentDTO;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted?: () => void;
}) {
  const remove = useDeleteDocument();
  const [busy, setBusy] = useState(false);
  const chunks = document.current?.chunkCount ?? null;

  const confirm = () => {
    setBusy(true);
    remove.mutate(document.id, {
      onSuccess: () => {
        toast.success(`“${document.title}” was deleted`, {
          description: "It's gone from search, and answers that used it have been removed.",
        });
        onOpenChange(false);
        onDeleted?.();
      },
      onError: (err) => toast.error("Couldn't delete the document", { description: errorMessage(err) }),
      onSettled: () => setBusy(false),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader
          icon={
            <IconBubble tone="danger">
              <Trash />
            </IconBubble>
          }
        >
          <DialogTitle>Delete “{document.title}”?</DialogTitle>
          <DialogDescription>This permanently removes:</DialogDescription>
        </DialogHeader>
        <ul className="space-y-2.5 rounded-2xl bg-rose-50/60 p-4 text-sm leading-relaxed text-ink-700">
          <li className="flex gap-2.5">
            <span className="mt-2 size-1.5 shrink-0 rounded-full bg-rose-400" aria-hidden />
            {document.versionCount > 1
              ? `All ${document.versionCount} versions of the document and their original files`
              : "The document and its original file"}
          </li>
          <li className="flex gap-2.5">
            <span className="mt-2 size-1.5 shrink-0 rounded-full bg-rose-400" aria-hidden />
            {chunks ? `Its search index (${pluralize(chunks, "passage")})` : "Its search index"}, so it can no longer be
            used to answer questions
          </li>
          <li className="flex gap-2.5">
            <span className="mt-2 size-1.5 shrink-0 rounded-full bg-rose-400" aria-hidden />
            Any answers in your chats that cited it. They&apos;ll show as removed; your questions stay.
          </li>
        </ul>
        <p className="mt-4 text-sm font-semibold text-ink-700">This can&apos;t be undone.</p>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Keep it
          </Button>
          <Button variant="danger" onClick={confirm} loading={busy}>
            Delete document
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
