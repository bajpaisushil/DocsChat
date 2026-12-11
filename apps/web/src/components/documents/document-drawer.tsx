"use client";

import type { DocumentDetailDTO, DocumentDTO, VersionChunkingDTO, VersionDTO } from "@docschat/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  Check,
  ExternalLink,
  FileUp,
  Info,
  MessageCircleQuestionMark,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash,
  TriangleExclamationPoint,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClasses } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconBubble,
} from "@/components/ui/dialog";
import { ProgressBar } from "@/components/ui/progress";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { api, errorMessage, isApiError } from "@/lib/api";
import { startConversation } from "@/lib/chat-store";
import { formatBytes, formatDate, formatPercent, isInFlight, KIND_LABELS, pluralize, STAGE_LABELS } from "@/lib/format";
import {
  useDeleteVersion,
  useDocument,
  useRagSettings,
  useReprocessDocument,
  useRetryVersion,
} from "@/lib/queries";
import { FileIcon, VersionStatus } from "./document-bits";

export function DocumentDrawer({
  documentId,
  onClose,
  onUploadVersion,
  onDelete,
}: {
  documentId: string | null;
  onClose: () => void;
  onUploadVersion: (doc: DocumentDTO) => void;
  onDelete: (doc: DocumentDTO) => void;
}) {
  return (
    <Sheet open={!!documentId} onOpenChange={(open) => (open ? undefined : onClose())}>
      <SheetContent side="right" aria-describedby={undefined}>
        {documentId ? (
          <DrawerBody documentId={documentId} onClose={onClose} onUploadVersion={onUploadVersion} onDelete={onDelete} />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function DrawerBody({
  documentId,
  onClose,
  onUploadVersion,
  onDelete,
}: {
  documentId: string;
  onClose: () => void;
  onUploadVersion: (doc: DocumentDTO) => void;
  onDelete: (doc: DocumentDTO) => void;
}) {
  const detail = useDocument(documentId);

  if (detail.isPending) {
    return (
      <>
        <SheetTitle className="sr-only">Loading document</SheetTitle>
        <div className="space-y-4 p-6">
          <Skeleton className="size-12 rounded-2xl" />
          <Skeleton className="h-7 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="mt-6 h-28 w-full rounded-3xl" />
          <Skeleton className="h-40 w-full rounded-3xl" />
        </div>
      </>
    );
  }

  if (detail.isError) {
    const missing = isApiError(detail.error) && detail.error.status === 404;
    return (
      <div className="flex h-full flex-col items-center justify-center p-8 text-center">
        <SheetTitle className="text-lg font-bold text-ink-900">
          {missing ? "This document isn't here anymore" : "We couldn't load this document"}
        </SheetTitle>
        <SheetDescription className="mt-2 text-sm text-ink-500">
          {missing ? "It may have been deleted." : errorMessage(detail.error, "Check your connection and try again.")}
        </SheetDescription>
        <div className="mt-6 flex gap-2.5">
          {missing ? null : (
            <Button variant="secondary" onClick={() => void detail.refetch()}>
              <RotateCcw /> Try again
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
        </div>
      </div>
    );
  }

  return (
    <DocumentDetails doc={detail.data} onClose={onClose} onUploadVersion={onUploadVersion} onDelete={onDelete} />
  );
}

function DocumentDetails({
  doc,
  onClose,
  onUploadVersion,
  onDelete,
}: {
  doc: DocumentDetailDTO;
  onClose: () => void;
  onUploadVersion: (doc: DocumentDTO) => void;
  onDelete: (doc: DocumentDTO) => void;
}) {
  const client = useQueryClient();
  const router = useRouter();
  const retry = useRetryVersion();
  const [asking, setAsking] = useState<string | null>(null);
  const shown = doc.current ?? doc.pending;
  const working = isInFlight(doc.pending);
  const failed = doc.pending?.status === "failed" ? doc.pending : null;
  const overview = doc.overview;
  const warnings = (doc.current ?? doc.pending)?.warnings ?? [];

  const ask = async (question: string) => {
    setAsking(question);
    try {
      const id = await startConversation(client, question, [doc.id]);
      onClose();
      router.push(`/chat/${id}`);
    } catch (err) {
      toast.error("Couldn't start the chat", { description: errorMessage(err) });
      setAsking(null);
    }
  };

  const meta = [
    shown ? KIND_LABELS[shown.fileKind] : null,
    doc.current?.pageCount ? pluralize(doc.current.pageCount, "page") : null,
    shown ? formatBytes(shown.sizeBytes) : null,
    `Added ${formatDate(doc.createdAt)}`,
  ].filter(Boolean);

  return (
    <>
      <SheetHeader>
        <div className="flex items-start gap-4">
          <FileIcon kind={shown?.fileKind} className="size-12" />
          <div className="min-w-0 pt-0.5">
            <SheetTitle className="break-words text-xl font-bold leading-snug tracking-tight text-ink-900">
              {doc.title}
            </SheetTitle>
            <SheetDescription className="mt-1 text-[13px] text-ink-500">{meta.join(" · ")}</SheetDescription>
            <div className="mt-3 flex flex-wrap gap-2">
              {doc.current ? <VersionStatus version={doc.current} compact /> : doc.pending ? <VersionStatus version={doc.pending} compact /> : null}
              {overview?.docType ? <Badge tone="brand">{overview.docType}</Badge> : null}
              <Badge tone="neutral">
                {doc.versionCount > 1 ? `Version ${doc.current?.versionNumber ?? doc.versionCount} of ${doc.versionCount}` : "Version 1"}
              </Badge>
            </div>
          </div>
        </div>
      </SheetHeader>

      <SheetBody className="space-y-7">
        {working && doc.pending ? (
          <section className="rounded-3xl border border-brand-100 bg-brand-50/60 p-4">
            <p className="text-sm font-semibold text-brand-900">
              {doc.current ? `Getting version ${doc.pending.versionNumber} ready` : "Getting this document ready"}
            </p>
            <ProgressBar
              className="mt-3"
              value={doc.pending.status === "processing" ? doc.pending.progress : null}
              label="Processing progress"
            />
            <p className="mt-2 flex justify-between text-xs text-brand-800/80">
              <span>{doc.pending.stage ? STAGE_LABELS[doc.pending.stage] : "Waiting to start"}</span>
              {doc.pending.status === "processing" ? <span>{formatPercent(doc.pending.progress)}</span> : null}
            </p>
            {doc.current ? (
              <p className="mt-2 text-xs text-brand-800/80">
                Until then, answers keep using version {doc.current.versionNumber}.
              </p>
            ) : null}
          </section>
        ) : null}

        {failed ? (
          <section className="rounded-3xl border border-rose-200 bg-rose-50/70 p-4">
            <p className="flex items-start gap-2 text-sm font-semibold text-rose-900">
              <TriangleExclamationPoint className="mt-0.5 size-4 shrink-0" aria-hidden />
              Version {failed.versionNumber} couldn&apos;t be processed
            </p>
            <p className="mt-1.5 text-sm leading-relaxed text-rose-800">
              {failed.error ?? "Something went wrong while processing this file."}
            </p>
            <Button
              size="sm"
              variant="secondary"
              className="mt-3"
              loading={retry.isPending}
              onClick={() =>
                retry.mutate(
                  { documentId: doc.id, versionId: failed.id },
                  { onError: (err) => toast.error("Couldn't retry", { description: errorMessage(err) }) },
                )
              }
            >
              {retry.isPending ? null : <RotateCcw />} Try again
            </Button>
          </section>
        ) : null}

        {overview ? (
          <section aria-labelledby="overview-heading">
            <h3 id="overview-heading" className="text-xs font-bold uppercase tracking-[0.08em] text-ink-400">
              Overview
            </h3>
            <p className="mt-2.5 text-[15px] leading-relaxed text-ink-700">{overview.summary}</p>
            {overview.keyPoints.length > 0 ? (
              <ul className="mt-4 space-y-2">
                {overview.keyPoints.map((point, i) => (
                  <li key={i} className="flex gap-2.5 text-sm leading-relaxed text-ink-700">
                    <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-emerald-50 text-emerald-600">
                      <Check className="size-3" strokeWidth={3} />
                    </span>
                    {point}
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="mt-3 text-xs text-ink-400">
              {overview.generatedBy === "extractive"
                ? "Summary taken from the document's own text."
                : `Summary written by ${overview.generatedBy}.`}
            </p>
          </section>
        ) : doc.current ? (
          <p className="text-sm text-ink-500">No overview is available for this document yet.</p>
        ) : null}

        {overview && overview.suggestedQuestions.length > 0 && doc.current ? (
          <section aria-labelledby="questions-heading">
            <h3
              id="questions-heading"
              className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-[0.08em] text-ink-400"
            >
              <Sparkles className="size-3.5 text-accent-500" aria-hidden /> Questions it can answer
            </h3>
            <ul className="mt-3 space-y-2">
              {overview.suggestedQuestions.map((question, i) => (
                <li key={i}>
                  <button
                    type="button"
                    disabled={asking !== null}
                    onClick={() => void ask(question)}
                    className="group flex w-full items-center gap-3 rounded-2xl border border-ink-100 bg-white px-4 py-3 text-left text-sm font-medium text-ink-700 shadow-soft transition hover:border-brand-200 hover:text-brand-800 disabled:opacity-60"
                  >
                    <span className="flex-1">{question}</span>
                    <ArrowRight className="size-4 shrink-0 text-ink-300 transition group-hover:translate-x-0.5 group-hover:text-brand-500" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {warnings.length > 0 ? (
          <section aria-labelledby="notes-heading">
            <h3 id="notes-heading" className="text-xs font-bold uppercase tracking-[0.08em] text-ink-400">
              Good to know
            </h3>
            <ul className="mt-3 space-y-2">
              {warnings.map((w, i) => {
                const informational = w.code === "tables_detected";
                return (
                  <li
                    key={i}
                    className={
                      informational
                        ? "flex gap-2.5 rounded-2xl bg-sky-50/80 p-3 text-sm leading-relaxed text-sky-900"
                        : "flex gap-2.5 rounded-2xl bg-amber-50/80 p-3 text-sm leading-relaxed text-amber-900"
                    }
                  >
                    {informational ? (
                      <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
                    ) : (
                      <TriangleExclamationPoint className="mt-0.5 size-4 shrink-0" aria-hidden />
                    )}
                    <span>
                      {w.message}
                      {w.pages && w.pages.length > 0 ? (
                        <span className="opacity-75">
                          {" "}
                          ({w.pages.length === 1 ? "page" : "pages"} {w.pages.slice(0, 12).join(", ")}
                          {w.pages.length > 12 ? "…" : ""})
                        </span>
                      ) : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        <VersionList doc={doc} />
      </SheetBody>

      <div className="flex shrink-0 flex-wrap gap-2.5 border-t border-ink-100/80 px-6 py-4">
        {doc.current ? (
          <Link href={`/chat?doc=${encodeURIComponent(doc.id)}`} onClick={onClose} className={buttonClasses()}>
            <MessageCircleQuestionMark /> Ask about this
          </Link>
        ) : null}
        <Button variant="secondary" onClick={() => onUploadVersion(doc)}>
          <FileUp /> New version
        </Button>
        <Button variant="danger-soft" className="sm:ml-auto" onClick={() => onDelete(doc)}>
          <Trash /> Delete
        </Button>
      </div>
    </>
  );
}

function VersionList({ doc }: { doc: DocumentDetailDTO }) {
  const [deleting, setDeleting] = useState<VersionDTO | null>(null);
  const removeVersion = useDeleteVersion();
  const currentId = doc.current?.id;

  return (
    <section aria-labelledby="versions-heading">
      <h3 id="versions-heading" className="text-xs font-bold uppercase tracking-[0.08em] text-ink-400">
        Versions
      </h3>
      <ol className="mt-3 space-y-2">
        {doc.versions.map((version) => {
          const isCurrent = version.id === currentId;
          const canDelete = !isCurrent && !isInFlight(version);
          return (
            <li key={version.id} className="rounded-2xl border border-ink-100 bg-white/90 px-4 py-3 shadow-soft">
              <div className="flex items-center gap-3">
                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-ink-100 text-sm font-bold text-ink-600">
                  v{version.versionNumber}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-ink-800">{version.filename}</p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-500">
                    <span>{formatDate(version.createdAt)}</span>
                    <span aria-hidden>·</span>
                    <span>{formatBytes(version.sizeBytes)}</span>
                    {isCurrent ? <Badge tone="success" className="h-5 text-[11px]">In use</Badge> : null}
                    {!isCurrent ? <VersionStatus version={version} compact /> : null}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  {version.status !== "uploading" ? (
                    <Tooltip content="Open original file">
                      <a
                        href={api.documents.fileUrl(doc.id, version.id)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={buttonClasses({ variant: "ghost", size: "icon-sm" })}
                        aria-label={`Open version ${version.versionNumber}`}
                      >
                        <ExternalLink />
                      </a>
                    </Tooltip>
                  ) : null}
                  {canDelete ? (
                    <Tooltip content="Delete this version">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Delete version ${version.versionNumber}`}
                        onClick={() => setDeleting(version)}
                      >
                        <Trash />
                      </Button>
                    </Tooltip>
                  ) : null}
                </div>
              </div>
              {isCurrent ? <PassageSizes doc={doc} version={version} /> : null}
            </li>
          );
        })}
      </ol>
      <Dialog open={deleting !== null} onOpenChange={(open) => (open ? undefined : setDeleting(null))}>
        <DialogContent>
          {deleting ? (
            <>
              <DialogHeader
                icon={
                  <IconBubble tone="danger">
                    <Trash />
                  </IconBubble>
                }
              >
                <DialogTitle>Delete version {deleting.versionNumber}?</DialogTitle>
                <DialogDescription>
                  This removes “{deleting.filename}” (version {deleting.versionNumber}) and any answers in your chats
                  that cited it. The version in use stays exactly as it is. This can&apos;t be undone.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="secondary" onClick={() => setDeleting(null)}>
                  Keep it
                </Button>
                <Button
                  variant="danger"
                  loading={removeVersion.isPending}
                  onClick={() =>
                    removeVersion.mutate(
                      { documentId: doc.id, versionId: deleting.id },
                      {
                        onSuccess: () => {
                          toast.success(`Version ${deleting.versionNumber} deleted`);
                          setDeleting(null);
                        },
                        onError: (err) => toast.error("Couldn't delete the version", { description: errorMessage(err) }),
                      },
                    )
                  }
                >
                  Delete version
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function describeSizes({ chunkTokens, chunkOverlapTokens }: VersionChunkingDTO): string {
  return `${chunkTokens} tokens with ${chunkOverlapTokens > 0 ? chunkOverlapTokens : "no"} overlap`;
}

/**
 * How the version in use was split and, once the search settings differ from that, a way to split
 * it again: a new version of the same file, nothing is uploaded.
 */
function PassageSizes({ doc, version }: { doc: DocumentDetailDTO; version: VersionDTO }) {
  const settings = useRagSettings();
  const reprocess = useReprocessDocument();
  const used = version.chunking;
  const wanted = settings.data?.values;
  // Versions from before sizes were recorded only count as different once the settings are custom.
  const changed = wanted
    ? used
      ? used.chunkTokens !== wanted.chunkTokens || used.chunkOverlapTokens !== wanted.chunkOverlapTokens
      : settings.data?.customized === true
    : false;
  const canSplitAgain = changed && !isInFlight(doc.pending);
  if (!used && !canSplitAgain) return null;

  const splitAgain = () =>
    reprocess.mutate(doc.id, {
      onSuccess: (result) =>
        toast.success(`Splitting “${result.title}” again`, {
          description: "Answers keep using the current version until it's ready.",
        }),
      onError: (err) => toast.error("Couldn't split the document again", { description: errorMessage(err) }),
    });

  return (
    <div className="mt-1.5 space-y-2 text-xs leading-relaxed text-ink-500 sm:pl-12">
      {used ? <p>Split into passages of about {describeSizes(used)}</p> : null}
      {canSplitAgain && wanted ? (
        <>
          <p>Your search settings changed after this document was processed (now {describeSizes(wanted)}).</p>
          <Button variant="secondary" size="sm" loading={reprocess.isPending} onClick={splitAgain}>
            {reprocess.isPending ? null : <RefreshCw />} Split again with your settings
          </Button>
        </>
      ) : null}
    </div>
  );
}
