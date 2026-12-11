"use client";

import type { CitationDTO, MessageDTO } from "@docschat/shared";
import { Check, CircleExclamationPoint, Copy, FileClock, Info, RotateCcw, Trash, X } from "lucide-react";
import { motion } from "motion/react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { LogoMark } from "@/components/ui/logo";
import { TypingDots } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { useBrowserRewrite } from "@/lib/browser-rewrite";
import type { ChatTurn } from "@/lib/chat-store";
import { healPartialMarkdown, trimPartialMarker } from "@/lib/citations";
import { CHAT_STAGE_LABELS, pageRange } from "@/lib/format";
import { cn } from "@/lib/utils";
import { AnswerBadge, PartialVerification, SourceCards } from "./answer-meta";
import { AnswerMarkdown } from "./markdown";

const spring = { type: "spring", stiffness: 260, damping: 26 } as const;

export function UserBubble({ content, animate = false }: { content: string; animate?: boolean }) {
  return (
    <motion.div
      initial={animate ? { opacity: 0, y: 14, scale: 0.97 } : false}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={spring}
      className="flex justify-end pl-10"
    >
      <div className="max-w-full whitespace-pre-wrap break-words rounded-3xl rounded-br-lg bg-brand-gradient px-[1.125rem] py-3 text-[15px] leading-relaxed text-white shadow-glow-sm sm:max-w-[80%]">
        {content}
      </div>
    </motion.div>
  );
}

function AssistantShell({
  children,
  below,
  tone = "default",
  animate = false,
}: {
  children: ReactNode;
  below?: ReactNode;
  tone?: "default" | "error" | "muted";
  animate?: boolean;
}) {
  return (
    <motion.div
      initial={animate ? { opacity: 0, y: 14 } : false}
      animate={{ opacity: 1, y: 0 }}
      transition={spring}
      className="flex gap-3 pr-2 sm:gap-4 sm:pr-8"
    >
      <span className="mt-1 hidden shrink-0 sm:block" aria-hidden>
        <LogoMark className="size-8" />
      </span>
      <div className="min-w-0 flex-1 space-y-3">
        <div
          className={cn(
            "rounded-3xl rounded-tl-lg border px-5 py-4 shadow-soft",
            tone === "error" && "border-rose-200/80 bg-rose-50/90",
            tone === "muted" && "border-dashed border-ink-200 bg-white/50 shadow-none",
            tone === "default" && "border-white/90 bg-white/90",
          )}
        >
          {children}
        </div>
        {below}
      </div>
    </motion.div>
  );
}

function copyText(message: MessageDTO): string {
  if (message.citations.length === 0) return message.content;
  const sources = message.citations.map((c) => {
    const pages = pageRange(c.pageStart, c.pageEnd);
    return `[${c.marker}] ${c.documentTitle} (version ${c.versionNumber})${pages ? `, ${pages}` : ""}`;
  });
  return `${message.content}\n\nSources:\n${sources.join("\n")}`;
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API needs a secure context; fall back to a hidden textarea.
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

function CopyButton({ message }: { message: MessageDTO }) {
  const [copied, setCopied] = useState(false);
  return (
    <Tooltip content={copied ? "Copied!" : "Copy answer"}>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Copy answer"
        onClick={async () => {
          const ok = await writeClipboard(copyText(message));
          if (ok) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          } else {
            toast.error("Couldn't copy", { description: "Select the text and copy it manually." });
          }
        }}
      >
        {copied ? <Check className="text-emerald-600" /> : <Copy />}
      </Button>
    </Tooltip>
  );
}

/** The model in the user's browser writing a passages-only answer itself, then the server's check. */
function BrowserRewritePanel({
  messageId,
  citations,
  onOpenCitation,
}: {
  messageId: string;
  citations: CitationDTO[];
  onOpenCitation: (citation: CitationDTO) => void;
}) {
  const rewrite = useBrowserRewrite(messageId);
  if (!rewrite || rewrite.phase === "kept") return null;
  return (
    <div className="rounded-2xl border border-brand-200/70 bg-brand-50/60 px-4 py-3.5">
      <p className="flex items-center gap-2 text-sm font-medium text-ink-600" role="status">
        <TypingDots className="text-brand-500" />
        {rewrite.phase === "checking"
          ? "Checking it against your documents…"
          : "Writing an answer with the model in your browser…"}
      </p>
      {rewrite.text ? (
        <div className="mt-3">
          <AnswerMarkdown
            text={healPartialMarkdown(trimPartialMarker(rewrite.text))}
            citations={citations}
            onOpenCitation={onOpenCitation}
          />
        </div>
      ) : null}
    </div>
  );
}

/** Why the passages stayed after the model in the browser tried to write the answer. */
function BrowserRewriteNote({ messageId }: { messageId: string }) {
  const rewrite = useBrowserRewrite(messageId);
  if (!rewrite || rewrite.phase !== "kept" || !rewrite.note) return null;
  return (
    <p className="flex items-start gap-1.5 pl-1 text-xs leading-relaxed text-ink-500">
      <Info className="mt-px size-3.5 shrink-0 text-ink-400" aria-hidden />
      {rewrite.note}
    </p>
  );
}

export function Tombstone() {
  return (
    <AssistantShell tone="muted">
      <p className="flex items-start gap-2.5 text-[15px] leading-relaxed text-ink-500">
        <Trash className="mt-0.5 size-4 shrink-0 text-ink-400" aria-hidden />
        This answer was removed because a document it used was deleted.
      </p>
    </AssistantShell>
  );
}

export function AssistantMessage({
  message,
  question,
  onOpenCitation,
  onAskAgain,
  canAskAgain,
}: {
  message: MessageDTO;
  /** The user question this message answers (for "Ask again"). */
  question: string | null;
  onOpenCitation: (citation: CitationDTO) => void;
  onAskAgain: (question: string) => void;
  canAskAgain: boolean;
}) {
  if (message.status === "redacted") return <Tombstone />;

  if (message.status === "error") {
    return (
      <AssistantShell tone="error">
        <p className="flex items-start gap-2.5 text-[15px] leading-relaxed text-rose-800">
          <CircleExclamationPoint className="mt-0.5 size-4.5 shrink-0" aria-hidden />
          {message.content || "This answer couldn't be finished."}
        </p>
        {question && canAskAgain ? (
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => onAskAgain(question)}>
            <RotateCcw /> Ask again
          </Button>
        ) : null}
      </AssistantShell>
    );
  }

  if (message.status === "streaming") {
    return (
      <AssistantShell>
        {message.content ? (
          <AnswerMarkdown
            text={healPartialMarkdown(trimPartialMarker(message.content))}
            citations={message.citations}
            onOpenCitation={onOpenCitation}
          />
        ) : null}
        <p className="mt-2 flex items-center gap-2 text-sm text-ink-500">
          <TypingDots className="text-brand-500" /> Still writing this answer…
        </p>
      </AssistantShell>
    );
  }

  const outdated = message.citations.filter((c) => !c.isCurrentVersion);
  const outdatedTitles = [...new Set(outdated.map((c) => c.documentTitle))];
  const verification = message.verification;

  return (
    <AssistantShell
      below={
        <>
          {message.answerStatus === "passages_only" ? (
            <BrowserRewritePanel
              messageId={message.id}
              citations={message.citations}
              onOpenCitation={onOpenCitation}
            />
          ) : null}
          <SourceCards citations={message.citations} onOpen={onOpenCitation} />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pl-1">
            {message.answerStatus === "partial" && verification && verification.flagged.length > 0 ? (
              <PartialVerification verification={verification} />
            ) : message.answerStatus ? (
              <AnswerBadge status={message.answerStatus} />
            ) : null}
            {message.model && message.provider !== "extractive" ? (
              <span className="text-xs text-ink-400">
                Answered by <span className="font-semibold text-ink-500">{message.model}</span>
              </span>
            ) : null}
            <span className="ml-auto flex items-center gap-0.5">
              {question && canAskAgain && message.status === "stopped" ? (
                <Tooltip content="Ask this question again">
                  <Button variant="ghost" size="icon-sm" aria-label="Ask again" onClick={() => onAskAgain(question)}>
                    <RotateCcw />
                  </Button>
                </Tooltip>
              ) : null}
              {message.content ? <CopyButton message={message} /> : null}
            </span>
          </div>
          {message.fallbackReason ? (
            <p className="flex items-start gap-1.5 pl-1 text-xs leading-relaxed text-ink-500">
              <Info className="mt-px size-3.5 shrink-0 text-ink-400" aria-hidden />
              {message.fallbackReason}
            </p>
          ) : null}
          {message.answerStatus === "passages_only" ? <BrowserRewriteNote messageId={message.id} /> : null}
          {outdated.length > 0 ? (
            <div className="flex flex-col gap-3 rounded-2xl border border-amber-200/80 bg-amber-50/80 p-3.5 sm:flex-row sm:items-center">
              <p className="flex flex-1 items-start gap-2 text-[13px] leading-relaxed text-amber-900">
                <FileClock className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span>
                  {outdatedTitles.length === 1 ? `“${outdatedTitles[0]}” has` : "Some documents have"} been updated since
                  this answer was written. It may be out of date.
                </span>
              </p>
              {question && canAskAgain ? (
                <Button variant="secondary" size="sm" onClick={() => onAskAgain(question)} className="self-start sm:self-auto">
                  <RotateCcw /> Ask again
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      }
    >
      {message.content ? (
        <AnswerMarkdown
          text={message.status === "stopped" ? healPartialMarkdown(trimPartialMarker(message.content)) : message.content}
          citations={message.citations}
          onOpenCitation={onOpenCitation}
        />
      ) : (
        <p className="text-[15px] text-ink-500">No answer was written.</p>
      )}
      {message.status === "stopped" ? (
        <p className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-ink-100 px-2.5 py-1 text-xs font-semibold text-ink-500">
          You stopped this answer
        </p>
      ) : null}
    </AssistantShell>
  );
}

/** The live answer while it streams (or its error). */
export function DraftAnswer({
  turn,
  onOpenCitation,
  onRetry,
  onDismiss,
}: {
  turn: ChatTurn;
  onOpenCitation: (citation: CitationDTO) => void;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const { draft } = turn;

  if (turn.phase === "error") {
    return (
      <AssistantShell tone="error" animate>
        <div role="alert" className="flex items-start gap-2.5">
          <CircleExclamationPoint className="mt-0.5 size-4.5 shrink-0 text-rose-600" aria-hidden />
          <div>
            <p className="text-[15px] font-semibold text-rose-900">We couldn&apos;t finish this answer</p>
            <p className="mt-1 text-sm leading-relaxed text-rose-800">
              {turn.error?.message ?? "Something went wrong."} Your question is safe. Try again in a moment.
            </p>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button size="sm" onClick={onRetry}>
            <RotateCcw /> Try again
          </Button>
          <Button size="sm" variant="ghost" onClick={onDismiss}>
            <X /> Dismiss
          </Button>
        </div>
      </AssistantShell>
    );
  }

  const stageLabel = draft.stage ? (draft.stageDetail ?? CHAT_STAGE_LABELS[draft.stage]) : "Getting started…";
  const text = healPartialMarkdown(trimPartialMarker(draft.text));

  return (
    <AssistantShell
      animate
      below={
        <div className="flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 pl-1 text-xs text-ink-500" aria-live="polite">
          {text ? (
            <span className="inline-flex items-center gap-2">
              <TypingDots className="text-brand-400" />
              {draft.stage === "verifying" ? CHAT_STAGE_LABELS.verifying : "Writing…"}
            </span>
          ) : null}
          {draft.model ? <span className="text-ink-400">{draft.model}</span> : null}
          {draft.notices.map((notice, i) => (
            <span key={i} className="inline-flex basis-full items-start gap-1.5 text-ink-500">
              <Info className="mt-px size-3.5 shrink-0 text-ink-400" aria-hidden />
              {notice}
            </span>
          ))}
        </div>
      }
    >
      {text ? (
        <AnswerMarkdown text={text} citations={draft.sources} onOpenCitation={onOpenCitation} streaming />
      ) : (
        <p className="flex items-center gap-3 text-[15px] text-ink-600" aria-live="polite">
          <TypingDots className="text-brand-500" />
          {stageLabel}
        </p>
      )}
    </AssistantShell>
  );
}
