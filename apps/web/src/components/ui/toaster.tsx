"use client";

import { CircleCheck, CircleExclamationPoint, Info, TriangleExclamationPoint } from "lucide-react";
import type { CSSProperties } from "react";
import { Toaster as Sonner } from "sonner";

const toasterStyle = {
  "--border-radius": "1.25rem",
  "--normal-bg": "rgb(255 255 255 / 0.96)",
  "--normal-border": "rgb(228 228 239 / 0.9)",
  "--normal-text": "var(--color-ink-800)",
  fontFamily: "var(--font-sans)",
} as CSSProperties;

export function Toaster() {
  return (
    <Sonner
      position="bottom-right"
      closeButton
      style={toasterStyle}
      icons={{
        success: <CircleCheck className="size-4.5 text-emerald-500" />,
        error: <CircleExclamationPoint className="size-4.5 text-rose-500" />,
        warning: <TriangleExclamationPoint className="size-4.5 text-amber-500" />,
        info: <Info className="size-4.5 text-brand-500" />,
      }}
      toastOptions={{
        classNames: {
          toast: "shadow-float! backdrop-blur-xl! gap-3! px-4! py-3.5!",
          title: "text-[14px]! font-semibold! text-ink-900!",
          description: "text-[13px]! text-ink-500!",
          actionButton: "rounded-full! bg-brand-600! px-3! font-semibold!",
          closeButton: "border-ink-200! bg-white! text-ink-500!",
        },
      }}
    />
  );
}
