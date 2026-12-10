import { useId } from "react";
import { cn } from "@/lib/utils";

/** The DocsChat bubble mark: a speech bubble holding a page, with a little warm bubble. */
export function LogoMark({ className }: { className?: string }) {
  const id = useId();
  const gradient = `${id}-g`;
  return (
    <svg viewBox="0 0 40 40" className={cn("size-9 shrink-0", className)} aria-hidden>
      <defs>
        <linearGradient id={gradient} x1="4" y1="4" x2="36" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#6366f1" />
          <stop offset="0.55" stopColor="#7c5cf3" />
          <stop offset="1" stopColor="#b05ee8" />
        </linearGradient>
      </defs>
      <path
        d="M19.5 5.5c8.6 0 15.5 6 15.5 13.6 0 7.5-6.9 13.6-15.5 13.6-1.7 0-3.3-.2-4.8-.7l-6.4 3.4c-.6.3-1.3-.2-1.1-.9l1.3-4.9C5.6 27.1 4 23.3 4 19.1 4 11.5 10.9 5.5 19.5 5.5Z"
        fill={`url(#${gradient})`}
      />
      <rect x="12.5" y="14" width="14" height="2.8" rx="1.4" fill="#fff" fillOpacity="0.95" />
      <rect x="12.5" y="19.4" width="9.5" height="2.8" rx="1.4" fill="#fff" fillOpacity="0.75" />
      <circle cx="33" cy="7.5" r="4" fill="#ffbb91" />
      <circle cx="32" cy="6.4" r="1.2" fill="#fff" fillOpacity="0.7" />
    </svg>
  );
}

export function Logo({ className, compact = false }: { className?: string; compact?: boolean }) {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <LogoMark />
      {compact ? null : (
        <span className="text-[19px] font-extrabold tracking-tight text-ink-900">
          Docs<span className="text-brand-gradient">Chat</span>
        </span>
      )}
    </span>
  );
}
