import { cn } from "@/lib/utils";

/**
 * Slow, blurred, low-opacity floating bubbles behind everything. Pure CSS; the global
 * prefers-reduced-motion rule freezes them.
 */
export function Bubbles({ className, intensity = "calm" }: { className?: string; intensity?: "calm" | "lively" }) {
  const lively = intensity === "lively";
  return (
    <div aria-hidden className={cn("pointer-events-none fixed inset-0 -z-10 overflow-hidden", className)}>
      <div
        className={cn(
          "absolute -left-32 -top-32 size-[34rem] animate-float-a rounded-full bg-brand-300 blur-[90px] will-change-transform",
          lively ? "opacity-45" : "opacity-30",
        )}
      />
      <div
        className={cn(
          "absolute -right-24 top-[12%] size-[26rem] animate-float-b rounded-full bg-accent-200 blur-[80px] will-change-transform",
          lively ? "opacity-60" : "opacity-40",
        )}
      />
      <div
        className={cn(
          "absolute -bottom-40 left-[18%] size-[36rem] animate-float-c rounded-full bg-sky-200 blur-[100px] will-change-transform",
          lively ? "opacity-50" : "opacity-35",
        )}
      />
      <div
        className={cn(
          "absolute bottom-[8%] right-[12%] size-[18rem] animate-float-a rounded-full bg-violet-300 blur-[70px] will-change-transform [animation-delay:-9s]",
          lively ? "opacity-35" : "opacity-20",
        )}
      />
    </div>
  );
}
