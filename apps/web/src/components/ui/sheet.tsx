"use client";

import { X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.Close;
export const SheetTitle = DialogPrimitive.Title;
export const SheetDescription = DialogPrimitive.Description;

/** A floating side panel (drawer). Right side for details, left side for mobile navigation. */
export function SheetContent({
  side = "right",
  className,
  children,
  hideClose = false,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & { side?: "left" | "right"; hideClose?: boolean }) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay
        className={cn(
          "fixed inset-0 z-50 bg-ink-950/20 backdrop-blur-[2px]",
          "data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out",
        )}
      />
      <DialogPrimitive.Content
        className={cn(
          "fixed inset-y-0 z-50 flex h-dvh w-full flex-col overflow-hidden bg-white/95 shadow-float backdrop-blur-2xl focus-visible:outline-none",
          "sm:inset-y-3 sm:h-[calc(100dvh-1.5rem)] sm:rounded-3xl sm:border sm:border-white/80",
          side === "right"
            ? "right-0 sm:right-3 sm:max-w-lg data-[state=open]:animate-sheet-in-right data-[state=closed]:animate-sheet-out-right"
            : "left-0 max-w-[20rem] sm:left-3 data-[state=open]:animate-sheet-in-left data-[state=closed]:animate-sheet-out-left",
          className,
        )}
        {...props}
      >
        {children}
        {hideClose ? null : (
          <DialogPrimitive.Close
            className="absolute right-4 top-4 z-10 grid size-9 place-items-center rounded-full bg-white/80 text-ink-500 shadow-soft transition hover:bg-white hover:text-ink-800"
            aria-label="Close"
          >
            <X className="size-4.5" />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function SheetHeader({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("shrink-0 border-b border-ink-100/80 px-6 pb-5 pt-6 pr-16", className)}>{children}</div>;
}

export function SheetBody({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("scrollbar-thin min-h-0 flex-1 overflow-y-auto px-6 py-5", className)} {...props} />;
}
