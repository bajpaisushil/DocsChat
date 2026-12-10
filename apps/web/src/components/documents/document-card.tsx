"use client";

import type { DocumentDTO } from "@docschat/shared";
import { Ellipsis, FileUp, Layers, MessageCircleQuestionMark, RotateCcw, Trash } from "lucide-react";
import { motion } from "motion/react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ProgressBar } from "@/components/ui/progress";
import { errorMessage } from "@/lib/api";
import { formatBytes, formatDate, formatPercent, isInFlight, KIND_LABELS, STAGE_LABELS } from "@/lib/format";
import { useRetryVersion } from "@/lib/queries";
import { attentionWarnings, FileIcon, VersionStatus, WarningsHint } from "./document-bits";

export function DocumentCard({
  document,
  onOpen,
  onUploadVersion,
  onDelete,
}: {
  document: DocumentDTO;
  onOpen: () => void;
  onUploadVersion: () => void;
  onDelete: () => void;
}) {
  const router = useRouter();
  const retry = useRetryVersion();
  const shown = document.pending ?? document.current;
  const kind = shown?.fileKind ?? null;
  const working = isInFlight(document.pending);
  const failed = document.pending?.status === "failed" ? document.pending : null;
  const warnings = attentionWarnings(document.current ?? document.pending);
  const meta = [
    kind ? KIND_LABELS[kind] : null,
    document.current?.pageCount ? `${document.current.pageCount} pages` : null,
    shown ? formatBytes(shown.sizeBytes) : null,
  ].filter(Boolean);

  const progress =
    document.pending?.status === "processing"
      ? document.pending.progress
      : document.pending?.status === "uploading" || document.pending?.status === "queued"
        ? null
        : 0;

  return (
    <motion.article
      layout="position"
      initial={{ opacity: 0, y: 16, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ type: "spring", stiffness: 260, damping: 26 }}
      className="group relative flex flex-col rounded-3xl border border-white/90 bg-white/75 p-5 shadow-card backdrop-blur-xl transition-[box-shadow,transform] duration-300 hover:-translate-y-0.5 hover:shadow-float"
    >
      <button
        type="button"
        onClick={onOpen}
        className="absolute inset-0 rounded-3xl focus-visible:outline-offset-[3px]"
        aria-label={`Open details for ${document.title}`}
      />
      <div className="flex items-start gap-3.5">
        <FileIcon kind={kind} />
        <div className="min-w-0 flex-1 pt-0.5">
          <h3 className="line-clamp-2 break-words text-[15px] font-bold leading-snug text-ink-900">{document.title}</h3>
          <p className="mt-1 truncate text-xs text-ink-500">{meta.join(" · ")}</p>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            className="relative z-10 -mr-1.5 -mt-1 grid size-9 shrink-0 place-items-center rounded-full text-ink-400 transition hover:bg-ink-900/5 hover:text-ink-700 data-[state=open]:bg-ink-900/5"
            aria-label={`Actions for ${document.title}`}
          >
            <Ellipsis className="size-5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              disabled={!document.current}
              onSelect={() => router.push(`/chat?doc=${encodeURIComponent(document.id)}`)}
            >
              <MessageCircleQuestionMark /> Ask about this
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onUploadVersion}>
              <FileUp /> Upload new version
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onOpen}>
              <Layers /> Version history
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive onSelect={onDelete}>
              <Trash /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {document.current ? (
          <VersionStatus version={document.current} compact />
        ) : document.pending ? (
          <VersionStatus version={document.pending} compact />
        ) : null}
        {document.current && document.pending && working ? (
          <Badge tone="brand" dot pulse>
            Updating to v{document.pending.versionNumber}
          </Badge>
        ) : null}
        {document.current && failed ? <Badge tone="danger">v{failed.versionNumber} failed</Badge> : null}
        {shown ? (
          <Badge tone="neutral" className="font-bold">
            v{(document.current ?? shown).versionNumber}
          </Badge>
        ) : null}
        <WarningsHint warnings={warnings} />
        <span className="ml-auto text-xs text-ink-400">{formatDate(document.updatedAt)}</span>
      </div>

      {working && document.pending ? (
        <div className="mt-4">
          <ProgressBar value={progress} label={`Processing ${document.title}`} />
          <p className="mt-1.5 flex justify-between text-xs text-ink-500">
            <span>
              {document.pending.status === "uploading"
                ? "Uploading"
                : document.pending.stage
                  ? STAGE_LABELS[document.pending.stage]
                  : "Waiting to start"}
            </span>
            {progress !== null ? <span className="tabular-nums">{formatPercent(progress)}</span> : null}
          </p>
        </div>
      ) : null}

      {failed ? (
        <div className="relative z-10 mt-4 rounded-2xl bg-rose-50/80 p-3 text-[13px] leading-relaxed text-rose-800">
          <p>{failed.error ?? "Something went wrong while processing this file."}</p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-2.5"
            loading={retry.isPending}
            onClick={() =>
              retry.mutate(
                { documentId: document.id, versionId: failed.id },
                {
                  onSuccess: () => toast.success("Trying again", { description: `Processing “${document.title}” again.` }),
                  onError: (err) => toast.error("Couldn't retry", { description: errorMessage(err) }),
                },
              )
            }
          >
            {retry.isPending ? null : <RotateCcw />} Try again
          </Button>
        </div>
      ) : null}
    </motion.article>
  );
}
