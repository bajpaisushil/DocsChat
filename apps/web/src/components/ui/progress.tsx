"use client";

import { Progress as ProgressPrimitive } from "radix-ui";
import { useId } from "react";
import { cn } from "@/lib/utils";

/** Pill progress bar. `value` is 0..1; null shows a gentle indeterminate shimmer. */
export function ProgressBar({
  value,
  className,
  label,
  tone = "brand",
}: {
  value: number | null;
  className?: string;
  label?: string;
  tone?: "brand" | "success" | "danger";
}) {
  const percent = value === null ? null : Math.round(Math.max(0, Math.min(1, value)) * 100);
  const fill =
    tone === "success" ? "bg-emerald-500" : tone === "danger" ? "bg-rose-500" : "bg-brand-gradient";
  return (
    <ProgressPrimitive.Root
      value={percent}
      max={100}
      aria-label={label}
      className={cn("relative h-2 w-full overflow-hidden rounded-full bg-ink-100", className)}
    >
      <ProgressPrimitive.Indicator
        className={cn(
          "h-full rounded-full",
          fill,
          percent === null
            ? "w-2/5 animate-indeterminate opacity-80"
            : "transition-[width] duration-500 ease-smooth",
        )}
        style={percent === null ? undefined : { width: `${Math.max(percent, 3)}%` }}
      />
    </ProgressPrimitive.Root>
  );
}

/** Round progress ring for compact spots (cards, list rows). */
export function ProgressRing({
  value,
  size = 36,
  stroke = 4,
  className,
  label,
}: {
  value: number | null;
  size?: number;
  stroke?: number;
  className?: string;
  label?: string;
}) {
  const gradientId = useId();
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const fraction = value === null ? 0.28 : Math.max(0, Math.min(1, value));
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className={cn("shrink-0 -rotate-90", value === null && "motion-keep animate-spin", className)}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value === null ? undefined : Math.round(fraction * 100)}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#6366f1" />
          <stop offset="100%" stopColor="#a259f2" />
        </linearGradient>
      </defs>
      <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--color-ink-100)" strokeWidth={stroke} />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke={`url(#${gradientId})`}
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - fraction)}
        className="transition-[stroke-dashoffset] duration-500 ease-smooth"
      />
    </svg>
  );
}
