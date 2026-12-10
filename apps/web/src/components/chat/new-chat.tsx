"use client";

import type { DocumentDetailDTO, DocumentDTO } from "@docschat/shared";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, FileUp, Sparkles } from "lucide-react";
import { motion } from "motion/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { useUploader } from "@/components/documents/use-uploader";
import { Button } from "@/components/ui/button";
import { LogoMark } from "@/components/ui/logo";
import { ProgressBar } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { api, errorMessage } from "@/lib/api";
import { startConversation } from "@/lib/chat-store";
import { documentNeedsPolling, firstName, formatPercent, STAGE_LABELS } from "@/lib/format";
import { queryKeys, useDocuments, useMe } from "@/lib/queries";
import { ACCEPT_ATTRIBUTE } from "@/lib/upload";
import { useGreeting } from "@/lib/use-now";
import { ComposerDock } from "./chat-view";
import { Composer } from "./composer";

interface Suggestion {
  question: string;
  documentId: string;
  documentTitle: string;
}

/** Interleave each document's suggested questions so the chips cover several documents. */
function pickSuggestions(details: DocumentDetailDTO[], max = 4): Suggestion[] {
  const queues = details.map((d) =>
    (d.overview?.suggestedQuestions ?? []).map((question) => ({ question, documentId: d.id, documentTitle: d.title })),
  );
  const out: Suggestion[] = [];
  for (let round = 0; out.length < max && queues.some((q) => q.length > round); round++) {
    for (const queue of queues) {
      const item = queue[round];
      if (item && out.length < max) out.push(item);
    }
  }
  return out;
}

export function NewChat({ initialDocumentId }: { initialDocumentId: string | null }) {
  const client = useQueryClient();
  const router = useRouter();
  const me = useMe();
  const documents = useDocuments();
  const greeting = useGreeting();
  const [scope, setScope] = useState<string[] | null>(initialDocumentId ? [initialDocumentId] : null);
  const [starting, setStarting] = useState(false);

  const ready = (documents.data ?? []).filter((d) => d.current);
  const recentReady = [...ready].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 3);
  const details = useQueries({
    queries: recentReady.map((d) => ({
      queryKey: queryKeys.document(d.id),
      queryFn: ({ signal }: { signal: AbortSignal }) => api.documents.get(d.id, signal),
      staleTime: 60_000,
    })),
  });
  const loadedDetails = details.map((q) => q.data).filter((d): d is DocumentDetailDTO => !!d);
  const suggestions = pickSuggestions(loadedDetails);
  const suggestionsLoading = details.some((q) => q.isPending);

  const start = async (text: string, documentIds: string[] | null) => {
    if (starting) return false;
    setStarting(true);
    try {
      const id = await startConversation(client, text, documentIds);
      router.push(`/chat/${id}`);
      return true;
    } catch (err) {
      toast.error("Couldn't start the chat", { description: errorMessage(err) });
      setStarting(false);
      return false;
    }
  };

  const name = me.data ? firstName(me.data.name) : "";
  const docs = documents.data ?? [];
  const processing = docs.filter(documentNeedsPolling);

  return (
    <div className="relative flex h-full flex-col">
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full max-w-2xl flex-col items-center px-5 pb-56 pt-[8vh] text-center sm:pt-[12vh]">
          <motion.div
            initial={{ opacity: 0, scale: 0.85, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            transition={{ type: "spring", stiffness: 200, damping: 18 }}
            className="relative"
          >
            <span className="absolute inset-0 -z-10 scale-150 rounded-full bg-brand-300/40 blur-2xl" aria-hidden />
            <LogoMark className="size-16" />
          </motion.div>
          <motion.h1
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.06, type: "spring", stiffness: 160, damping: 20 }}
            className="mt-6 text-balance text-3xl font-extrabold tracking-tight text-ink-950 sm:text-[2.1rem]"
          >
            {greeting}
            {name ? `, ${name}` : ""}
          </motion.h1>
          <motion.p
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.12, type: "spring", stiffness: 160, damping: 20 }}
            className="mt-2.5 text-pretty text-[17px] text-ink-500"
          >
            {docs.length === 0 && documents.isSuccess
              ? "Upload a document and ask anything about it."
              : "What would you like to know from your documents?"}
          </motion.p>

          <div className="mt-10 w-full">
            {documents.isPending ? (
              <div className="flex flex-wrap justify-center gap-2.5" aria-hidden>
                <Skeleton className="h-11 w-64 rounded-full" />
                <Skeleton className="h-11 w-52 rounded-full" />
                <Skeleton className="h-11 w-56 rounded-full" />
              </div>
            ) : docs.length === 0 ? (
              <UploadCta />
            ) : ready.length === 0 ? (
              <ProcessingCard documents={processing} />
            ) : suggestionsLoading ? (
              <div className="flex flex-wrap justify-center gap-2.5" aria-hidden>
                <Skeleton className="h-11 w-64 rounded-full" />
                <Skeleton className="h-11 w-52 rounded-full" />
              </div>
            ) : suggestions.length > 0 ? (
              <div>
                <p className="mb-3.5 flex items-center justify-center gap-1.5 text-xs font-bold uppercase tracking-[0.08em] text-ink-400">
                  <Sparkles className="size-3.5 text-accent-500" aria-hidden /> Try asking
                </p>
                <ul className="flex flex-wrap justify-center gap-2.5">
                  {suggestions.map((s, i) => (
                    <motion.li
                      key={`${s.documentId}-${i}`}
                      initial={{ opacity: 0, y: 12, scale: 0.96 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      transition={{ delay: 0.15 + i * 0.06, type: "spring", stiffness: 220, damping: 20 }}
                    >
                      <button
                        type="button"
                        disabled={starting}
                        onClick={() => void start(s.question, [s.documentId])}
                        title={`From “${s.documentTitle}”`}
                        className="group inline-flex max-w-full items-center gap-2 rounded-full border border-white/90 bg-white/80 px-4 py-2.5 text-left text-sm font-medium text-ink-700 shadow-soft backdrop-blur transition hover:-translate-y-0.5 hover:border-brand-200 hover:text-brand-800 hover:shadow-card disabled:opacity-60"
                      >
                        <span className="line-clamp-2">{s.question}</span>
                        <ArrowRight className="size-4 shrink-0 text-ink-300 transition group-hover:translate-x-0.5 group-hover:text-brand-500" />
                      </button>
                    </motion.li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <ComposerDock>
        <Composer
          onSend={(text) => start(text, scope)}
          streaming={false}
          disabled={starting}
          scope={scope}
          onScopeChange={setScope}
          documents={docs}
          autoFocus
          placeholder={docs.length === 0 ? "Upload a document first, then ask anything…" : undefined}
        />
      </ComposerDock>
    </div>
  );
}

function UploadCta() {
  const upload = useUploader();
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: 0.15, type: "spring", stiffness: 160, damping: 20 }}
      className="mx-auto max-w-md rounded-3xl border border-white/90 bg-white/75 p-7 shadow-card backdrop-blur-xl"
    >
      <span className="mx-auto grid size-12 place-items-center rounded-2xl bg-brand-50 text-brand-600">
        <FileUp className="size-5.5" />
      </span>
      <h2 className="mt-4 text-lg font-bold text-ink-900">Add your first document</h2>
      <p className="mt-1.5 text-[15px] leading-relaxed text-ink-500">
        PDF, Word, text, CSV or Excel. We&apos;ll read it and you can start asking right away.
      </p>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={ACCEPT_ATTRIBUTE}
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length > 0 && upload(files)) router.push("/documents");
        }}
      />
      <div className="mt-6 flex flex-col justify-center gap-2.5 sm:flex-row">
        <Button size="lg" onClick={() => inputRef.current?.click()}>
          <FileUp /> Upload a document
        </Button>
        <Link href="/documents" className="inline-flex h-12 items-center justify-center px-4 text-sm font-semibold text-brand-700 hover:underline">
          Go to Documents
        </Link>
      </div>
    </motion.div>
  );
}

function ProcessingCard({ documents }: { documents: DocumentDTO[] }) {
  return (
    <div className="mx-auto max-w-md rounded-3xl border border-white/90 bg-white/75 p-6 text-left shadow-card backdrop-blur-xl">
      <h2 className="font-bold text-ink-900">Getting your documents ready</h2>
      <p className="mt-1 text-sm text-ink-500">You can ask as soon as one is ready. This usually takes a minute.</p>
      <ul className="mt-5 space-y-4">
        {documents.slice(0, 3).map((doc) => {
          const v = doc.pending ?? doc.current;
          const progress = v?.status === "queued" || v?.status === "uploading" ? null : (v?.progress ?? null);
          return (
            <li key={doc.id}>
              <div className="mb-1.5 flex items-center justify-between gap-3 text-sm">
                <span className="truncate font-semibold text-ink-800">{doc.title}</span>
                <span className="shrink-0 text-xs text-ink-500">
                  {v?.stage ? STAGE_LABELS[v.stage] : "Waiting to start"}
                  {progress !== null ? ` · ${formatPercent(progress)}` : ""}
                </span>
              </div>
              <ProgressBar value={progress} label={`Preparing ${doc.title}`} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
