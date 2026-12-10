import type { Metadata } from "next";
import { NewChat } from "@/components/chat/new-chat";

export const metadata: Metadata = { title: "New chat" };

export default async function NewChatPage({ searchParams }: PageProps<"/chat">) {
  const { doc } = await searchParams;
  const documentId = typeof doc === "string" && doc ? doc : null;
  // Keyed so "Ask about this" (?doc=…) and a plain "New chat" each start fresh.
  return <NewChat key={documentId ?? "all"} initialDocumentId={documentId} />;
}
