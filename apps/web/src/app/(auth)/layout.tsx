import Link from "next/link";
import type { ReactNode } from "react";
import { Logo } from "@/components/ui/logo";

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col items-center px-4 py-8 sm:py-12">
      <Link href="/" aria-label="DocsChat home" className="mb-8 rounded-2xl sm:mb-10">
        <Logo />
      </Link>
      <main className="w-full max-w-[26rem]">{children}</main>
      <p className="mt-auto pt-10 text-center text-xs text-ink-400">
        Answers only from your documents, with sources you can check.
      </p>
    </div>
  );
}
