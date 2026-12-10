"use client";

import type { ConversationDTO, UserDTO } from "@docschat/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  ChevronsUpDown,
  Ellipsis,
  FileText,
  LogOut,
  MessageCircle,
  PencilLine,
  Plus,
  Settings,
  Trash,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Logo } from "@/components/ui/logo";
import { Skeleton } from "@/components/ui/skeleton";
import { api, errorMessage } from "@/lib/api";
import { useChatTurn } from "@/lib/chat-store";
import { documentNeedsPolling, groupByRecency, initials } from "@/lib/format";
import { useConversations, useDeleteConversation, useDocuments, useUpdateConversation } from "@/lib/queries";
import { useNow } from "@/lib/use-now";
import { cn } from "@/lib/utils";

export function SidebarContent({ user, onNavigate }: { user: UserDTO; onNavigate?: () => void }) {
  const pathname = usePathname();
  const documents = useDocuments();
  const processing = documents.data?.filter(documentNeedsPolling).length ?? 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="px-5 pb-1 pt-5">
        <Link href="/chat" onClick={onNavigate} className="inline-flex rounded-2xl" aria-label="DocsChat">
          <Logo />
        </Link>
      </div>
      <div className="px-4 pt-4">
        <Link
          href="/chat"
          onClick={onNavigate}
          className="flex h-11 w-full items-center justify-center gap-2 rounded-full bg-brand-gradient text-[15px] font-semibold text-white shadow-glow-sm transition hover:shadow-glow hover:brightness-105 active:scale-[0.98]"
        >
          <Plus className="size-4.5" /> New chat
        </Link>
      </div>
      <nav className="space-y-1 px-3 pt-4" aria-label="Main">
        <NavItem
          href="/documents"
          icon={<FileText />}
          active={pathname.startsWith("/documents")}
          onNavigate={onNavigate}
          extra={
            processing > 0 ? (
              <span className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-brand-100 px-2 py-0.5 text-[11px] font-bold text-brand-700">
                <span className="motion-keep size-1.5 animate-pulse rounded-full bg-brand-500" />
                {processing}
              </span>
            ) : null
          }
        >
          Documents
        </NavItem>
        <NavItem href="/settings" icon={<Settings />} active={pathname.startsWith("/settings")} onNavigate={onNavigate}>
          Settings
        </NavItem>
      </nav>

      <div className="mt-5 px-6 pb-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-ink-400">Chats</div>
      <ConversationList pathname={pathname} onNavigate={onNavigate} />

      <div className="border-t border-ink-900/5 p-3">
        <UserMenu user={user} onNavigate={onNavigate} />
      </div>
    </div>
  );
}

function NavItem({
  href,
  icon,
  active,
  children,
  extra,
  onNavigate,
}: {
  href: string;
  icon: ReactNode;
  active: boolean;
  children: ReactNode;
  extra?: ReactNode;
  onNavigate?: () => void;
}) {
  return (
    <Link
      href={href}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex h-10 items-center gap-3 rounded-2xl px-3 text-[15px] font-semibold transition-colors [&_svg]:size-[18px]",
        active
          ? "bg-white text-ink-900 shadow-soft [&_svg]:text-brand-600"
          : "text-ink-600 hover:bg-white/60 hover:text-ink-900 [&_svg]:text-ink-400",
      )}
    >
      {icon}
      {children}
      {extra}
    </Link>
  );
}

function ConversationList({ pathname, onNavigate }: { pathname: string; onNavigate?: () => void }) {
  const conversations = useConversations();
  const now = useNow();

  if (conversations.isPending) {
    return (
      <div className="space-y-2 px-4 pt-1" aria-hidden>
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-8" style={{ opacity: 1 - i * 0.2 }} />
        ))}
      </div>
    );
  }
  if (conversations.isError) {
    return (
      <div className="px-6 pt-1 text-sm text-ink-500">
        Couldn&apos;t load your chats.{" "}
        <button className="font-semibold text-brand-700 hover:underline" onClick={() => void conversations.refetch()}>
          Try again
        </button>
      </div>
    );
  }
  if (conversations.data.length === 0) {
    return (
      <p className="px-6 pt-1 text-sm leading-relaxed text-ink-400">
        Your chats will appear here. Start one with <span className="font-semibold text-ink-500">New chat</span>.
      </p>
    );
  }

  const groups = groupByRecency(conversations.data, now);
  return (
    <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-3 pb-3">
      {groups.map((group) => (
        <section key={group.label} className="pt-2 first:pt-0" aria-label={group.label}>
          <h3 className="px-3 pb-1 pt-2 text-xs font-semibold text-ink-400">{group.label}</h3>
          <ul className="space-y-0.5">
            {group.items.map((conversation) => (
              <ConversationItem
                key={conversation.id}
                conversation={conversation}
                active={pathname === `/chat/${conversation.id}`}
                onNavigate={onNavigate}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function ConversationItem({
  conversation,
  active,
  onNavigate,
}: {
  conversation: ConversationDTO;
  active: boolean;
  onNavigate?: () => void;
}) {
  const router = useRouter();
  const turn = useChatTurn(conversation.id);
  const rename = useUpdateConversation();
  const remove = useDeleteConversation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(conversation.title);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const saveTitle = () => {
    const title = draft.trim();
    setEditing(false);
    if (!title || title === conversation.title) return;
    rename.mutate(
      { id: conversation.id, body: { title: title.slice(0, 120) } },
      { onError: (err) => toast.error("Couldn't rename the chat", { description: errorMessage(err) }) },
    );
  };

  const confirmDelete = () => {
    setConfirmOpen(false);
    if (active) router.push("/chat");
    remove.mutate(conversation.id, {
      onSuccess: () => toast.success("Chat deleted"),
      onError: (err) => toast.error("Couldn't delete the chat", { description: errorMessage(err) }),
    });
  };

  if (editing) {
    return (
      <li>
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={saveTitle}
          onKeyDown={(e) => {
            if (e.key === "Enter") saveTitle();
            if (e.key === "Escape") {
              setDraft(conversation.title);
              setEditing(false);
            }
          }}
          aria-label="Chat title"
          className="h-9 w-full rounded-xl border border-brand-300 bg-white px-3 text-sm text-ink-900 outline-none ring-4 ring-brand-500/15"
        />
      </li>
    );
  }

  return (
    <li className="group relative">
      <Link
        href={`/chat/${conversation.id}`}
        onClick={onNavigate}
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex h-9 items-center gap-2 rounded-xl pl-3 pr-9 text-sm transition-colors",
          active ? "bg-white font-semibold text-ink-900 shadow-soft" : "text-ink-600 hover:bg-white/60 hover:text-ink-900",
        )}
      >
        {turn?.phase === "streaming" ? (
          <span className="motion-keep size-2 shrink-0 animate-pulse rounded-full bg-brand-500" aria-label="Answering" />
        ) : (
          <MessageCircle className={cn("size-3.5 shrink-0", active ? "text-brand-500" : "text-ink-300")} aria-hidden />
        )}
        <span className="truncate">{conversation.title || "New chat"}</span>
      </Link>
      <DropdownMenu>
        <DropdownMenuTrigger
          className={cn(
            "absolute right-1 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-lg text-ink-400 transition hover:bg-ink-900/5 hover:text-ink-700",
            "opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 lg:opacity-0 lg:group-hover:opacity-100",
          )}
          aria-label={`Options for ${conversation.title || "chat"}`}
        >
          <Ellipsis className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-44">
          <DropdownMenuItem
            onSelect={() => {
              setDraft(conversation.title);
              setEditing(true);
            }}
          >
            <PencilLine /> Rename
          </DropdownMenuItem>
          <DropdownMenuItem destructive onSelect={() => setConfirmOpen(true)}>
            <Trash /> Delete chat
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader
            icon={
              <IconBubble tone="danger">
                <Trash />
              </IconBubble>
            }
          >
            <DialogTitle>Delete this chat?</DialogTitle>
            <DialogDescription>
              “{conversation.title || "New chat"}” and all of its questions and answers will be removed. Your documents
              stay exactly as they are.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setConfirmOpen(false)}>
              Keep it
            </Button>
            <Button variant="danger" onClick={confirmDelete}>
              Delete chat
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </li>
  );
}

function UserMenu({ user, onNavigate }: { user: UserDTO; onNavigate?: () => void }) {
  const router = useRouter();
  const client = useQueryClient();
  const [signingOut, setSigningOut] = useState(false);

  const signOut = async () => {
    setSigningOut(true);
    try {
      await api.auth.logout();
    } catch {
      // Even if the server call fails, leave the app locally.
    }
    client.clear();
    onNavigate?.();
    router.replace("/login");
    toast("You're signed out", { description: "See you soon!" });
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="flex w-full items-center gap-3 rounded-2xl p-2 text-left transition hover:bg-white/70 data-[state=open]:bg-white/80">
        <Avatar name={user.name} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-ink-900">{user.name}</span>
          <span className="block truncate text-xs text-ink-500">{user.email}</span>
        </span>
        <ChevronsUpDown className="size-4 shrink-0 text-ink-400" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-[var(--radix-dropdown-menu-trigger-width)]">
        <DropdownMenuLabel>Signed in as {user.email}</DropdownMenuLabel>
        <DropdownMenuItem
          onSelect={() => {
            onNavigate?.();
            router.push("/settings");
          }}
        >
          <Settings /> Settings
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            onNavigate?.();
            router.push("/documents");
          }}
        >
          <FileText /> Documents
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={signingOut} onSelect={() => void signOut()}>
          <LogOut /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Avatar({ name, className }: { name: string; className?: string }) {
  return (
    <span
      className={cn(
        "grid size-9 shrink-0 place-items-center rounded-full bg-gradient-to-br from-accent-300 to-brand-400 text-[13px] font-bold text-white shadow-soft",
        className,
      )}
      aria-hidden
    >
      {initials(name)}
    </span>
  );
}
