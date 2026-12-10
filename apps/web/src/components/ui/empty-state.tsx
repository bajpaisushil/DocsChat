import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function EmptyState({
  icon,
  title,
  description,
  children,
  className,
}: {
  icon: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center px-6 py-12 text-center", className)}>
      <div className="relative mb-6">
        <span className="absolute -inset-4 rounded-full bg-brand-200/40 blur-xl" aria-hidden />
        <span className="absolute -right-3 -top-2 size-5 rounded-full bg-accent-200/90" aria-hidden />
        <span className="absolute -bottom-1 -left-3 size-3 rounded-full bg-sky-200" aria-hidden />
        <span className="relative grid size-16 place-items-center rounded-[1.4rem] bg-brand-gradient text-white shadow-glow [&_svg]:size-7">
          {icon}
        </span>
      </div>
      <h3 className="text-lg font-bold tracking-tight text-ink-900">{title}</h3>
      {description ? <p className="mt-2 max-w-sm text-[15px] leading-relaxed text-ink-500">{description}</p> : null}
      {children ? <div className="mt-6 flex flex-wrap items-center justify-center gap-3">{children}</div> : null}
    </div>
  );
}
