"use client";

import type { UserDTO } from "@docschat/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LogOut, RotateCcw, TriangleExclamationPoint } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Avatar } from "@/components/shell/sidebar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconBubble,
} from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { api, errorMessage } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { useMe, useSystemStatus, useUpdateMe } from "@/lib/queries";
import { BrowserModelCard } from "./browser-model";
import { AdvancedKeys } from "./byok";
import { EngineCard, LocalModelCard, PrivacyCard } from "./engine";
import { SearchSettings } from "./search-settings";

export function SettingsView() {
  const me = useMe();
  const status = useSystemStatus({ poll: true });

  return (
    <div className="h-full overflow-y-auto scrollbar-thin">
      <div className="mx-auto max-w-3xl space-y-5 px-4 pb-16 pt-4 sm:px-8 lg:pt-10">
        <header className="pb-2">
          <h1 className="text-3xl font-extrabold tracking-tight text-ink-950">Settings</h1>
          <p className="mt-1.5 text-[15px] text-ink-500">How DocsChat answers, how private it is, and your account.</p>
        </header>

        {me.data ? <PrivacyCard user={me.data} status={status.data} /> : null}

        {status.isPending ? (
          <>
            <Skeleton className="h-80 rounded-3xl" />
            <Skeleton className="h-56 rounded-3xl" />
          </>
        ) : status.isError ? (
          <Card>
            <CardContent className="flex flex-wrap items-center gap-4">
              <p className="flex-1 text-sm text-ink-600">
                {errorMessage(status.error, "We couldn't load the AI engine status.")}
              </p>
              <Button variant="secondary" size="sm" onClick={() => void status.refetch()}>
                <RotateCcw /> Try again
              </Button>
            </CardContent>
          </Card>
        ) : (
          <>
            <EngineCard status={status.data} />
            <LocalModelCard status={status.data} />
            <BrowserModelCard />
          </>
        )}

        <AdvancedKeys />

        <SearchSettings />

        {me.data ? <AccountCard user={me.data} /> : null}
      </div>
    </div>
  );
}

function AccountCard({ user }: { user: UserDTO }) {
  const router = useRouter();
  const client = useQueryClient();
  const update = useUpdateMe();
  const [name, setName] = useState(user.name);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmText, setConfirmText] = useState("");

  const remove = useMutation({
    mutationFn: () => api.auth.deleteAccount({ confirm: "DELETE" }),
    onSuccess: () => {
      client.clear();
      router.replace("/");
      toast.success("Your account was deleted", { description: "All your documents, chats and keys are gone." });
    },
  });

  const signOut = useMutation({
    mutationFn: () => api.auth.logout(),
    onSettled: () => {
      client.clear();
      router.replace("/login");
      toast("You're signed out", { description: "See you soon!" });
    },
  });

  const trimmed = name.trim();
  const nameChanged = trimmed !== user.name && trimmed.length > 0;

  const saveName = (e: FormEvent) => {
    e.preventDefault();
    if (!nameChanged) return;
    update.mutate(
      { name: trimmed.slice(0, 80) },
      {
        onSuccess: () => toast.success("Name updated"),
        onError: (err) => toast.error("Couldn't update your name", { description: errorMessage(err) }),
      },
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Account</CardTitle>
        <CardDescription>Member since {formatDate(user.createdAt)}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="flex items-center gap-4">
          <Avatar name={user.name} className="size-12 text-base" />
          <div className="min-w-0">
            <p className="truncate font-semibold text-ink-900">{user.name}</p>
            <p className="truncate text-sm text-ink-500">{user.email}</p>
          </div>
          <Button variant="secondary" size="sm" className="ml-auto" onClick={() => signOut.mutate()} loading={signOut.isPending}>
            {signOut.isPending ? null : <LogOut />} Sign out
          </Button>
        </div>

        <form onSubmit={saveName} className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <Field label="Your name" className="flex-1">
            {(p) => <Input {...p} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={80} />}
          </Field>
          <Button type="submit" variant="secondary" disabled={!nameChanged} loading={update.isPending} className="h-11">
            Save name
          </Button>
        </form>

        <div className="rounded-3xl border border-rose-200/70 bg-rose-50/50 p-5">
          <h3 className="font-bold text-rose-900">Delete account</h3>
          <p className="mt-1 text-sm leading-relaxed text-rose-800/90">
            Permanently deletes your account with every document, chat, answer and saved key. This can&apos;t be undone.
          </p>
          <Button variant="danger" size="sm" className="mt-4" onClick={() => setDeleteOpen(true)}>
            Delete my account
          </Button>
        </div>
      </CardContent>

      <Dialog
        open={deleteOpen}
        onOpenChange={(open) => {
          setDeleteOpen(open);
          if (!open) setConfirmText("");
        }}
      >
        <DialogContent>
          <DialogHeader
            icon={
              <IconBubble tone="danger">
                <TriangleExclamationPoint />
              </IconBubble>
            }
          >
            <DialogTitle>Delete your account for good?</DialogTitle>
            <DialogDescription>
              Everything goes: your documents and their files, all chats and answers, and any API keys you saved. There
              is no undo.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (confirmText === "DELETE") remove.mutate();
            }}
          >
            <Field
              label={
                <>
                  Type <span className="font-mono text-rose-700">DELETE</span> to confirm
                </>
              }
              error={remove.error ? errorMessage(remove.error) : null}
            >
              {(p) => (
                <Input
                  {...p}
                  value={confirmText}
                  onChange={(e) => setConfirmText(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="DELETE"
                />
              )}
            </Field>
            <DialogFooter>
              <Button variant="secondary" onClick={() => setDeleteOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="danger" disabled={confirmText !== "DELETE"} loading={remove.isPending}>
                Delete everything
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
