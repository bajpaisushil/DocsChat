"use client";

import { Layers } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconBubble,
} from "@/components/ui/dialog";
import { formatDate } from "@/lib/format";
import { cancelUpload, resolveChoice, useUploads } from "@/lib/upload-store";

/** "Is this a new version of X?" — shown for the first upload waiting on that decision. */
export function UploadChoiceDialog() {
  const uploads = useUploads();
  const item = uploads.find((u) => u.phase === "awaiting_choice" && u.candidate);
  const candidate = item?.candidate ?? null;
  const currentVersion = candidate?.current ?? candidate?.pending ?? null;

  return (
    <Dialog
      open={!!item}
      onOpenChange={(open) => {
        if (!open && item) cancelUpload(item.id);
      }}
    >
      <DialogContent>
        {item && candidate ? (
          <>
            <DialogHeader
              icon={
                <IconBubble>
                  <Layers />
                </IconBubble>
              }
            >
              <DialogTitle>Is this a new version of “{candidate.title}”?</DialogTitle>
              <DialogDescription>
                <span className="font-semibold text-ink-800">{item.name}</span> looks like an updated copy of a document you
                already have
                {currentVersion ? ` (version ${currentVersion.versionNumber}, added ${formatDate(currentVersion.createdAt)})` : ""}.
              </DialogDescription>
            </DialogHeader>
            <ul className="space-y-2 rounded-2xl bg-ink-50 p-4 text-sm leading-relaxed text-ink-600">
              <li>
                <span className="font-semibold text-ink-800">New version:</span> answers will use this file from now on.
                The old version is kept in its history.
              </li>
              <li>
                <span className="font-semibold text-ink-800">Separate document:</span> both stay searchable side by side.
              </li>
            </ul>
            <DialogFooter className="sm:justify-between">
              <Button variant="ghost" onClick={() => cancelUpload(item.id)}>
                Cancel upload
              </Button>
              <div className="flex flex-col-reverse gap-2.5 sm:flex-row">
                <Button variant="secondary" onClick={() => resolveChoice(item.id, "separate")}>
                  Separate document
                </Button>
                <Button onClick={() => resolveChoice(item.id, "new_version")} autoFocus>
                  New version
                </Button>
              </div>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
