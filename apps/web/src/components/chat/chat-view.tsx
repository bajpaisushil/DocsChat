"use client";

import type { CitationDTO, MessageDTO } from "@docschat/shared";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, MessageCircleQuestionMark, Plus, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button, buttonClasses } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage, isApiError } from "@/lib/api";
import { dismissTurn, retryTurn, sendMessage, stopTurn, useChatTurn } from "@/lib/chat-store";
import { useConversation, useDocuments, useUpdateConversation } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { Composer } from "./composer";
import { AssistantMessage, DraftAnswer, UserBubble } from "./messages";
import { SourceDrawer } from "./source-drawer";

/** Keeps the newest message in view unless the reader has scrolled up on purpose. */
export function useStickToBottom(ready: boolean) {
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const ignoreUntil = useRef(0);
  const [showJump, setShowJump] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!ready || !container || !content) return;
    const onScroll = () => {
      const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
      if (performance.now() >= ignoreUntil.current) stick.current = distance < 96;
      setShowJump(distance > 280);
    };
    const observer = new ResizeObserver(() => {
      if (stick.current) container.scrollTop = container.scrollHeight;
    });
    container.addEventListener("scroll", onScroll, { passive: true });
    observer.observe(content);
    return () => {
      container.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [ready]);

  const scrollToBottom = useCallback((smooth = false) => {
    const container = containerRef.current;
    stick.current = true;
    if (!container) return;
    if (smooth) ignoreUntil.current = performance.now() + 800;
    container.scrollTo({ top: container.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);

  return { containerRef, contentRef, showJump, scrollToBottom };
}

function previousQuestion(messages: MessageDTO[], index: number): string | null {
  for (let i = index - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user") return m.content;
  }
  return null;
}

export function ChatView({ conversationId }: { conversationId: string }) {
  const client = useQueryClient();
  const conversation = useConversation(conversationId);
  const turn = useChatTurn(conversationId);
  const documents = useDocuments();
  const updateConversation = useUpdateConversation();
  const [openCitation, setOpenCitation] = useState<CitationDTO | null>(null);
  const { containerRef, contentRef, showJump, scrollToBottom } = useStickToBottom(conversation.isSuccess);

  const streaming = turn?.phase === "streaming";
  const onOpenCitation = useCallback((citation: CitationDTO) => setOpenCitation(citation), []);

  const ask = (text: string) => {
    if (streaming) return false;
    if (turn?.phase === "error") dismissTurn(conversationId);
    sendMessage(client, conversationId, text);
    scrollToBottom();
    return true;
  };

  if (conversation.isPending) return <ChatSkeleton />;

  if (conversation.isError) {
    const missing = isApiError(conversation.error) && conversation.error.status === 404;
    return (
      <div className="grid h-full place-items-center p-6">
        <EmptyState
          icon={<MessageCircleQuestionMark />}
          title={missing ? "This chat isn't here anymore" : "We couldn't open this chat"}
          description={
            missing
              ? "It may have been deleted. Start a new chat to keep asking your documents."
              : errorMessage(conversation.error, "Check your connection and try again.")
          }
        >
          {missing ? null : (
            <Button variant="secondary" onClick={() => void conversation.refetch()}>
              <RotateCcw /> Try again
            </Button>
          )}
          <Link href="/chat" className={buttonClasses()}>
            <Plus /> New chat
          </Link>
        </EmptyState>
      </div>
    );
  }

  const { conversation: meta, messages: serverMessages } = conversation.data;
  const pendingUserId = turn?.userMessage?.id;
  const messages = serverMessages.filter((m) => !(turn && m.status === "streaming") && m.id !== pendingUserId);
  const docs = documents.data ?? [];

  return (
    <div className="relative flex h-full flex-col">
      <header className="hidden h-16 shrink-0 items-center gap-3 px-8 lg:flex">
        <h1 className="truncate text-[15px] font-bold text-ink-900">{meta.title || "New chat"}</h1>
      </header>

      <div ref={containerRef} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto" aria-label="Conversation">
        <div ref={contentRef} className="mx-auto max-w-3xl space-y-7 px-4 pb-52 pt-4 sm:px-6 lg:pt-2">
          {messages.length === 0 && !turn ? (
            <p className="pt-16 text-center text-[15px] text-ink-500">Ask your first question below.</p>
          ) : null}
          {messages.map((message, index) =>
            message.role === "user" ? (
              <UserBubble key={message.id} content={message.content} />
            ) : (
              <AssistantMessage
                key={message.id}
                message={message}
                question={previousQuestion(messages, index)}
                onOpenCitation={onOpenCitation}
                onAskAgain={ask}
                canAskAgain={!streaming}
              />
            ),
          )}
          {turn ? (
            <>
              <UserBubble key={`turn-${turn.clientId}`} content={turn.content} animate />
              <DraftAnswer
                key={`draft-${turn.clientId}`}
                turn={turn}
                onOpenCitation={onOpenCitation}
                onRetry={() => retryTurn(client, conversationId)}
                onDismiss={() => dismissTurn(conversationId)}
              />
            </>
          ) : null}
        </div>
      </div>

      <ComposerDock
        jump={
          showJump ? (
            <button
              type="button"
              onClick={() => scrollToBottom(true)}
              className="pointer-events-auto mx-auto mb-3 flex animate-pop-in items-center gap-1.5 rounded-full border border-white/90 bg-white/95 px-3.5 py-2 text-[13px] font-semibold text-ink-700 shadow-float transition hover:text-brand-700"
            >
              <ArrowDown className="size-4" /> Jump to latest
            </button>
          ) : null
        }
      >
        <Composer
          onSend={ask}
          onStop={() => stopTurn(client, conversationId)}
          streaming={streaming}
          scope={meta.documentIds}
          documents={docs}
          onScopeChange={(documentIds) =>
            updateConversation.mutate(
              { id: conversationId, body: { documentIds } },
              { onError: (err) => toast.error("Couldn't change which documents to search", { description: errorMessage(err) }) },
            )
          }
        />
      </ComposerDock>

      <SourceDrawer citation={openCitation} onClose={() => setOpenCitation(null)} />
    </div>
  );
}

export function ComposerDock({ children, jump }: { children: ReactNode; jump?: ReactNode }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col bg-gradient-to-t from-canvas via-canvas/80 to-transparent px-3 pb-3 pt-12 sm:px-6 sm:pb-4">
      {jump}
      <div className="pointer-events-auto">{children}</div>
      <p className="mt-2 text-center text-[11px] text-ink-400">
        Answers come only from your documents and show their sources. Always worth a quick check.
      </p>
    </div>
  );
}

function ChatSkeleton() {
  return (
    <div className="mx-auto flex h-full max-w-3xl flex-col gap-7 px-4 pt-10 sm:px-6" aria-busy="true" aria-label="Loading chat">
      <Skeleton className="ml-auto h-12 w-2/3 rounded-3xl rounded-br-lg" />
      <div className="flex gap-4">
        <Skeleton className="hidden size-8 shrink-0 rounded-full sm:block" />
        <div className="flex-1 space-y-3">
          <Skeleton className="h-28 w-full rounded-3xl rounded-tl-lg" />
          <div className="flex gap-2">
            <Skeleton className="h-12 w-48" />
            <Skeleton className="h-12 w-48" />
          </div>
        </div>
      </div>
      <Skeleton className={cn("ml-auto h-12 w-1/2 rounded-3xl rounded-br-lg")} />
    </div>
  );
}
