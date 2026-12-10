import Link from "next/link";
import { Compass } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";

export default function NotFound() {
  return (
    <main className="grid min-h-dvh place-items-center p-6">
      <EmptyState
        icon={<Compass />}
        title="We couldn't find that page"
        description="The link may be old, or the page was moved. Let's get you back on track."
      >
        <Link href="/" className={buttonClasses({ size: "lg" })}>
          Go to DocsChat
        </Link>
      </EmptyState>
    </main>
  );
}
