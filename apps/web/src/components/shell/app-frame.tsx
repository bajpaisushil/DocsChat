"use client";

import type { UserDTO } from "@docschat/shared";
import { PanelLeft, RotateCcw, SquarePen, WifiOff } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { UploadChoiceDialog } from "@/components/documents/upload-choice-dialog";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Logo } from "@/components/ui/logo";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { isApiError } from "@/lib/api";
import { useMe } from "@/lib/queries";
import { SidebarContent } from "./sidebar";

/** Client-side auth guard + app shell (sidebar on desktop, drawer on mobile). */
export function AppFrame({ children }: { children: ReactNode }) {
  const me = useMe();
  const router = useRouter();
  const pathname = usePathname();
  const unauthorized = isApiError(me.error) && me.error.status === 401;

  useEffect(() => {
    if (unauthorized) router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [unauthorized, pathname, router]);

  if (unauthorized) return <ShellSkeleton />;
  if (me.data) return <Shell user={me.data}>{children}</Shell>;
  if (me.isError) {
    return (
      <main className="grid min-h-dvh place-items-center p-6">
        <EmptyState
          icon={<WifiOff />}
          title="We can't reach DocsChat right now"
          description="Check your internet connection. If you run DocsChat yourself, make sure the API server is running, then try again."
        >
          <Button size="lg" onClick={() => void me.refetch()} loading={me.isFetching}>
            {me.isFetching ? null : <RotateCcw />} Try again
          </Button>
        </EmptyState>
      </main>
    );
  }
  return <ShellSkeleton />;
}

function Shell({ user, children }: { user: UserDTO; children: ReactNode }) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  return (
    <div className="flex h-dvh">
      <a
        href="#main"
        className="fixed left-3 top-3 z-[70] -translate-y-20 rounded-full bg-white px-4 py-2 text-sm font-semibold text-brand-700 shadow-float transition focus:translate-y-0"
      >
        Skip to content
      </a>
      <aside className="hidden w-[18.5rem] shrink-0 p-3 pr-0 lg:block" aria-label="Sidebar">
        <div className="glass flex h-full flex-col overflow-hidden rounded-3xl shadow-card">
          <SidebarContent user={user} />
        </div>
      </aside>

      <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
        <SheetContent side="left" className="lg:hidden" aria-describedby={undefined}>
          <SheetTitle className="sr-only">Menu</SheetTitle>
          <SheetDescription className="sr-only">Chats, documents and settings</SheetDescription>
          <SidebarContent user={user} onNavigate={() => setDrawerOpen(false)} />
        </SheetContent>
      </Sheet>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-2 px-3 lg:hidden">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open menu"
            aria-expanded={drawerOpen}
          >
            <PanelLeft className="size-5!" />
          </Button>
          <Link href="/chat" aria-label="DocsChat, new chat" className="rounded-2xl">
            <Logo className="[&_svg]:size-8" />
          </Link>
          <Tooltip content="New chat">
            <Link href="/chat" aria-label="New chat" className="grid size-10 place-items-center rounded-full text-ink-600 transition hover:bg-ink-900/5">
              <SquarePen className="size-5" />
            </Link>
          </Tooltip>
        </header>
        <main id="main" tabIndex={-1} className="relative min-h-0 flex-1 focus-visible:outline-none">
          {children}
        </main>
      </div>
      <UploadChoiceDialog />
    </div>
  );
}

function ShellSkeleton() {
  return (
    <div className="flex h-dvh" aria-busy="true" aria-label="Loading DocsChat">
      <div className="hidden w-[18.5rem] shrink-0 p-3 pr-0 lg:block">
        <div className="glass flex h-full flex-col gap-4 rounded-3xl p-4 shadow-card">
          <Skeleton className="h-9 w-36" />
          <Skeleton className="h-10 w-full rounded-full" />
          <div className="space-y-2 pt-2">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
          <div className="space-y-2 pt-6">
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-8 w-full" style={{ opacity: 1 - i * 0.15 }} />
            ))}
          </div>
        </div>
      </div>
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
        <Skeleton className="size-16 rounded-[1.4rem]" />
        <Skeleton className="h-6 w-64" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
    </div>
  );
}
