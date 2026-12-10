"use client";

import { CloudOff, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";

export default function SegmentError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <main className="grid min-h-dvh place-items-center p-6">
      <EmptyState
        icon={<CloudOff />}
        title="Something went wrong"
        description="This screen hit an unexpected problem. Your documents and chats are safe. Try again, or reload the page."
      >
        <Button size="lg" onClick={() => retry()}>
          <RotateCcw /> Try again
        </Button>
      </EmptyState>
    </main>
  );
}
