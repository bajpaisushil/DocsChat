"use client";

import type { DocumentDTO } from "@docschat/shared";
import { CloudUpload, FilePlus, FileUp, RotateCcw, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useSearchParams } from "next/navigation";
import { useCallback, useRef, useState, type DragEvent } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ProgressBar } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "@/lib/api";
import { formatBytes, formatPercent, KIND_LABELS } from "@/lib/format";
import { useDocuments, useSystemStatus } from "@/lib/queries";
import { ACCEPT_ATTRIBUTE, kindOf } from "@/lib/upload";
import { cancelUpload, dismissUpload, type UploadItem, useUploads } from "@/lib/upload-store";
import { cn } from "@/lib/utils";
import { DeleteDocumentDialog, FileIcon } from "./document-bits";
import { DocumentCard } from "./document-card";
import { DocumentDrawer } from "./document-drawer";
import { useUploader } from "./use-uploader";

function hasFiles(e: DragEvent) {
  return Array.from(e.dataTransfer.types).includes("Files");
}

export function DocumentsView() {
  const documents = useDocuments();
  const status = useSystemStatus();
  const uploads = useUploads();
  const upload = useUploader();
  const searchParams = useSearchParams();
  const openId = searchParams.get("doc");
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const pickerRef = useRef<HTMLInputElement>(null);
  const versionPickerRef = useRef<HTMLInputElement>(null);
  const [versionTarget, setVersionTarget] = useState<DocumentDTO | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DocumentDTO | null>(null);

  // Shallow URL updates (no server round-trip); Next keeps useSearchParams in sync.
  const setOpenId = useCallback((id: string | null) => {
    const url = id ? `/documents?doc=${encodeURIComponent(id)}` : "/documents";
    window.history.replaceState(null, "", url);
  }, []);

  const pickVersionFile = (doc: DocumentDTO) => {
    setVersionTarget(doc);
    versionPickerRef.current?.click();
  };

  const limits = status.data?.limits;
  const docs = documents.data ?? [];

  const onDrop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    upload(Array.from(e.dataTransfer.files));
  };

  return (
    <div
      className="relative h-full overflow-y-auto scrollbar-thin"
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDragOver={(e) => {
        if (hasFiles(e)) e.preventDefault();
      }}
      onDrop={onDrop}
    >
      <input
        ref={pickerRef}
        type="file"
        multiple
        accept={ACCEPT_ATTRIBUTE}
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length > 0) upload(files);
        }}
      />
      <input
        ref={versionPickerRef}
        type="file"
        accept={ACCEPT_ATTRIBUTE}
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length > 0 && versionTarget) upload(files.slice(0, 1), versionTarget);
          setVersionTarget(null);
        }}
      />

      <div className="mx-auto max-w-6xl px-4 pb-16 pt-4 sm:px-8 lg:pt-10">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-3xl font-extrabold tracking-tight text-ink-950">Documents</h1>
            <p className="mt-1.5 text-[15px] text-ink-500">
              Everything here can be searched when you ask a question. Only you can see your files.
            </p>
          </div>
          {docs.length > 0 ? (
            <Button onClick={() => pickerRef.current?.click()}>
              <FileUp /> Upload
            </Button>
          ) : null}
        </header>

        <Dropzone
          compact={docs.length > 0}
          active={dragging}
          maxUploadMb={limits?.maxUploadMb ?? null}
          onBrowse={() => pickerRef.current?.click()}
        />

        <UploadQueue items={uploads} />

        <section aria-label="Your documents" className="mt-8">
          {documents.isPending ? (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-40 rounded-3xl" />
              ))}
            </div>
          ) : documents.isError ? (
            <EmptyState
              icon={<RotateCcw />}
              title="We couldn't load your documents"
              description={errorMessage(documents.error, "Check your connection and try again.")}
            >
              <Button variant="secondary" onClick={() => void documents.refetch()}>
                <RotateCcw /> Try again
              </Button>
            </EmptyState>
          ) : docs.length === 0 ? (
            uploads.length === 0 ? (
              <p className="mt-2 text-center text-sm text-ink-400">
                No documents yet. Your first upload will appear right here.
              </p>
            ) : null
          ) : (
            <motion.div layout className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              <AnimatePresence initial={false}>
                {docs.map((doc) => (
                  <DocumentCard
                    key={doc.id}
                    document={doc}
                    onOpen={() => setOpenId(doc.id)}
                    onUploadVersion={() => pickVersionFile(doc)}
                    onDelete={() => setDeleteTarget(doc)}
                  />
                ))}
              </AnimatePresence>
            </motion.div>
          )}
        </section>
      </div>

      <AnimatePresence>
        {dragging ? (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="pointer-events-none fixed inset-0 z-40 grid place-items-center bg-brand-50/70 backdrop-blur-sm"
          >
            <motion.div
              initial={{ scale: 0.9 }}
              animate={{ scale: 1 }}
              className="flex flex-col items-center gap-3 rounded-[2rem] border-2 border-dashed border-brand-300 bg-white/90 px-12 py-10 text-center shadow-float"
            >
              <CloudUpload className="size-10 text-brand-500" />
              <p className="text-lg font-bold text-ink-900">Drop to upload</p>
              <p className="text-sm text-ink-500">We&apos;ll check each file and get it ready.</p>
            </motion.div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      <DocumentDrawer
        documentId={openId}
        onClose={() => setOpenId(null)}
        onUploadVersion={pickVersionFile}
        onDelete={(doc) => setDeleteTarget(doc)}
      />
      {deleteTarget ? (
        <DeleteDocumentDialog
          document={deleteTarget}
          open
          onOpenChange={(open) => {
            if (!open) setDeleteTarget(null);
          }}
          onDeleted={() => {
            if (openId === deleteTarget.id) setOpenId(null);
          }}
        />
      ) : null}
    </div>
  );
}

function Dropzone({
  compact,
  active,
  maxUploadMb,
  onBrowse,
}: {
  compact: boolean;
  active: boolean;
  maxUploadMb: number | null;
  onBrowse: () => void;
}) {
  const limitText = `PDF, Word, text, Markdown, CSV or Excel${maxUploadMb ? ` · up to ${maxUploadMb} MB each` : ""}`;
  if (compact) {
    return (
      <button
        type="button"
        onClick={onBrowse}
        className={cn(
          "mt-6 flex w-full items-center gap-4 rounded-3xl border-2 border-dashed px-5 py-4 text-left transition",
          active
            ? "border-brand-400 bg-brand-50/80"
            : "border-ink-200/80 bg-white/40 hover:border-brand-300 hover:bg-white/70",
        )}
      >
        <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-brand-50 text-brand-600">
          <FilePlus className="size-5" />
        </span>
        <span className="min-w-0">
          <span className="block text-[15px] font-semibold text-ink-800">
            Drop files here or <span className="text-brand-700 underline decoration-brand-300 underline-offset-4">browse</span>
          </span>
          <span className="block truncate text-[13px] text-ink-500">{limitText}</span>
        </span>
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onBrowse}
      className={cn(
        "group mt-6 flex w-full flex-col items-center rounded-[2rem] border-2 border-dashed px-6 py-14 text-center transition-all duration-300 sm:py-20",
        active
          ? "scale-[1.01] border-brand-400 bg-brand-50/80"
          : "border-ink-200/90 bg-white/45 hover:border-brand-300 hover:bg-white/70",
      )}
    >
      <span className="relative">
        <span className="absolute -inset-5 rounded-full bg-brand-200/50 blur-xl transition group-hover:bg-brand-300/50" aria-hidden />
        <span className="absolute -right-4 -top-2 size-4 rounded-full bg-accent-200" aria-hidden />
        <span className="relative grid size-16 place-items-center rounded-[1.4rem] bg-brand-gradient text-white shadow-glow transition-transform duration-300 group-hover:-translate-y-1">
          <CloudUpload className="size-7" />
        </span>
      </span>
      <span className="mt-6 text-xl font-bold text-ink-900">Drop your documents here</span>
      <span className="mt-2 text-[15px] text-ink-500">
        or <span className="font-semibold text-brand-700 underline decoration-brand-300 underline-offset-4">browse your files</span>
      </span>
      <span className="mt-4 text-[13px] text-ink-400">{limitText}</span>
    </button>
  );
}

const PHASE_TEXT: Record<UploadItem["phase"], string> = {
  checking: "Checking the file…",
  awaiting_choice: "Waiting for your choice…",
  uploading: "Uploading",
  finishing: "Finishing upload…",
  done: "Uploaded! Getting it ready…",
  error: "Upload failed",
};

function UploadQueue({ items }: { items: UploadItem[] }) {
  const upload = useUploader();
  if (items.length === 0) return null;
  return (
    <ul className="mt-5 space-y-2.5" aria-label="Uploads" aria-live="polite">
      <AnimatePresence initial={false}>
        {items.map((item) => (
          <motion.li
            key={item.id}
            layout
            initial={{ opacity: 0, y: -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.18 } }}
            className={cn(
              "flex items-center gap-4 rounded-3xl border bg-white/80 px-4 py-3.5 shadow-soft backdrop-blur",
              item.phase === "error" ? "border-rose-200" : "border-white/90",
            )}
          >
            <FileIcon kind={kindOf(item.name)} className="size-10" />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-3">
                <p className="truncate text-sm font-semibold text-ink-900">
                  {item.name}
                  {item.targetDocument ? (
                    <span className="font-normal text-ink-500"> · new version of “{item.targetDocument.title}”</span>
                  ) : null}
                </p>
                <span className="shrink-0 text-xs text-ink-400">
                  {formatBytes(item.size)}
                  {kindOf(item.name) ? ` · ${KIND_LABELS[kindOf(item.name) ?? "txt"]}` : ""}
                </span>
              </div>
              {item.phase === "error" ? (
                <p className="mt-1 text-[13px] text-rose-700">{item.error}</p>
              ) : (
                <div className="mt-2 flex items-center gap-3">
                  <ProgressBar
                    value={item.phase === "checking" || item.phase === "awaiting_choice" ? null : item.progress}
                    tone={item.phase === "done" ? "success" : "brand"}
                    label={`Uploading ${item.name}`}
                    className="h-1.5"
                  />
                  <span className="w-44 shrink-0 text-right text-xs text-ink-500 max-sm:w-28">
                    {item.phase === "uploading" ? `${PHASE_TEXT.uploading} ${formatPercent(item.progress)}` : PHASE_TEXT[item.phase]}
                  </span>
                </div>
              )}
            </div>
            {item.phase === "error" ? (
              <div className="flex shrink-0 gap-1">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    dismissUpload(item.id);
                    upload([item.file], item.targetDocument);
                  }}
                >
                  <RotateCcw /> Retry
                </Button>
                <Button variant="ghost" size="icon-sm" aria-label={`Dismiss ${item.name}`} onClick={() => dismissUpload(item.id)}>
                  <X />
                </Button>
              </div>
            ) : item.phase !== "done" ? (
              <Button variant="ghost" size="icon-sm" aria-label={`Cancel uploading ${item.name}`} onClick={() => cancelUpload(item.id)}>
                <X />
              </Button>
            ) : null}
          </motion.li>
        ))}
      </AnimatePresence>
    </ul>
  );
}
