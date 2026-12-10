"use client";

import type { DocumentDTO } from "@docschat/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useCallback } from "react";
import { toast } from "sonner";
import { useSystemStatus } from "@/lib/queries";
import { enqueueUploads } from "@/lib/upload-store";

/** Returns `upload(files, targetDocument?)` with friendly toasts for every outcome. */
export function useUploader() {
  const client = useQueryClient();
  const router = useRouter();
  const status = useSystemStatus();
  const maxUploadMb = status.data?.limits.maxUploadMb ?? null;

  return useCallback(
    (files: readonly File[], targetDocument: DocumentDTO | null = null) => {
      const rejected = enqueueUploads(client, files, {
        maxUploadMb,
        targetDocument,
        hooks: {
          onDuplicate: (existing, fileName) => {
            toast(existing ? `Already uploaded as “${existing.title}”` : "You've already uploaded this file", {
              description: `“${fileName}” is identical to a file you already have, so nothing new was uploaded.`,
              action: existing
                ? { label: "Open it", onClick: () => router.push(`/documents?doc=${encodeURIComponent(existing.id)}`) }
                : undefined,
              duration: 8000,
            });
          },
          onUploaded: (doc, fileName) => {
            toast.success(`“${fileName}” uploaded`, {
              description:
                doc.versionCount > 1
                  ? `Saved as version ${doc.pending?.versionNumber ?? doc.versionCount} of “${doc.title}”. We're getting it ready.`
                  : "We're getting it ready to answer questions. This usually takes a minute.",
            });
          },
        },
      });
      for (const { file, reason } of rejected) {
        toast.error(`Can't upload “${file.name}”`, { description: reason, duration: 8000 });
      }
      return rejected.length < files.length;
    },
    [client, router, maxUploadMb],
  );
}
