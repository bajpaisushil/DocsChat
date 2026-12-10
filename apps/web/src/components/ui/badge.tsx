import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

const TONES = {
  neutral: { pill: "bg-ink-100 text-ink-600 ring-ink-200/60", dot: "bg-ink-400" },
  brand: { pill: "bg-brand-50 text-brand-700 ring-brand-200/70", dot: "bg-brand-500" },
  success: { pill: "bg-emerald-50 text-emerald-700 ring-emerald-200/70", dot: "bg-emerald-500" },
  warning: { pill: "bg-amber-50 text-amber-800 ring-amber-200/80", dot: "bg-amber-500" },
  danger: { pill: "bg-rose-50 text-rose-700 ring-rose-200/70", dot: "bg-rose-500" },
  info: { pill: "bg-sky-50 text-sky-700 ring-sky-200/70", dot: "bg-sky-500" },
} as const;

export type BadgeTone = keyof typeof TONES;

export function Badge({
  tone = "neutral",
  dot = false,
  pulse = false,
  className,
  children,
  ...props
}: ComponentProps<"span"> & { tone?: BadgeTone; dot?: boolean; pulse?: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex h-6 max-w-full shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-semibold ring-1 ring-inset",
        "[&_svg]:size-3.5 [&_svg]:shrink-0",
        TONES[tone].pill,
        className,
      )}
      {...props}
    >
      {dot ? (
        <span className="relative flex size-1.5">
          {pulse ? (
            <span className={cn("absolute inline-flex size-full animate-ping rounded-full opacity-60", TONES[tone].dot)} />
          ) : null}
          <span className={cn("relative inline-flex size-1.5 rounded-full", TONES[tone].dot)} />
        </span>
      ) : null}
      {children}
    </span>
  );
}

export function StatusDot({ tone, className, label }: { tone: BadgeTone; className?: string; label?: string }) {
  return (
    <span
      className={cn("inline-block size-2.5 shrink-0 rounded-full ring-4", TONES[tone].dot, ringFor(tone), className)}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}

function ringFor(tone: BadgeTone) {
  switch (tone) {
    case "success":
      return "ring-emerald-500/15";
    case "warning":
      return "ring-amber-500/15";
    case "danger":
      return "ring-rose-500/15";
    case "info":
      return "ring-sky-500/15";
    case "brand":
      return "ring-brand-500/15";
    default:
      return "ring-ink-400/15";
  }
}
