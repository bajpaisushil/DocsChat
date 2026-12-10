import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function Skeleton({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      aria-hidden
      className={cn(
        "animate-shimmer rounded-2xl bg-[linear-gradient(90deg,rgb(228_228_239/0.7)_0%,rgb(241_241_247/0.95)_50%,rgb(228_228_239/0.7)_100%)] bg-[length:200%_100%]",
        className,
      )}
      {...props}
    />
  );
}
