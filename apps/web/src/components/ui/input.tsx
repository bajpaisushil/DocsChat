import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export const fieldBase = cn(
  "w-full rounded-2xl border border-ink-200 bg-white/85 text-[15px] text-ink-900 placeholder:text-ink-400",
  "shadow-[inset_0_1px_2px_rgb(37_26_80/0.04)] transition-[border-color,box-shadow,background-color] duration-200",
  "hover:border-ink-300 focus-visible:border-brand-400 focus-visible:bg-white focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand-500/15",
  "disabled:cursor-not-allowed disabled:opacity-60",
  "aria-[invalid=true]:border-rose-400 aria-[invalid=true]:focus-visible:ring-rose-500/15",
);

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input className={cn(fieldBase, "h-11 px-4", className)} {...props} />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea className={cn(fieldBase, "min-h-24 px-4 py-3 leading-relaxed", className)} {...props} />;
}
