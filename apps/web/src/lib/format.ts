import type {
  ChatStage,
  ConversationDTO,
  DocumentDTO,
  FileKind,
  LlmProviderId,
  ProcessingStage,
  ProviderState,
  VersionDTO,
} from "@docschat/shared";

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatPercent(fraction: number): string {
  return `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
}

const dateFormatter = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : dateFormatter.format(date);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : dateTimeFormatter.format(date);
}

export type RecencyGroup = "Today" | "Yesterday" | "Previous 7 days" | "Previous 30 days" | "Older";

const startOfDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** Group conversations by how recently they were updated ("now" passed in to keep render pure). */
export function groupByRecency(
  conversations: readonly ConversationDTO[],
  nowMs: number,
): { label: RecencyGroup; items: ConversationDTO[] }[] {
  const today = startOfDay(nowMs);
  const day = 24 * 60 * 60 * 1000;
  const order: RecencyGroup[] = ["Today", "Yesterday", "Previous 7 days", "Previous 30 days", "Older"];
  const buckets = new Map<RecencyGroup, ConversationDTO[]>();
  const sorted = [...conversations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const conversation of sorted) {
    const t = new Date(conversation.updatedAt).getTime();
    const label: RecencyGroup =
      t >= today
        ? "Today"
        : t >= today - day
          ? "Yesterday"
          : t >= today - 7 * day
            ? "Previous 7 days"
            : t >= today - 30 * day
              ? "Previous 30 days"
              : "Older";
    const list = buckets.get(label) ?? [];
    list.push(conversation);
    buckets.set(label, list);
  }
  return order.filter((label) => buckets.has(label)).map((label) => ({ label, items: buckets.get(label) ?? [] }));
}

export const STAGE_LABELS: Record<ProcessingStage, string> = {
  queued: "Waiting to start",
  parsing: "Reading the file",
  ocr: "Reading scanned pages",
  chunking: "Organizing sections",
  embedding: "Indexing for search",
  summarizing: "Writing a summary",
  finalizing: "Almost ready",
};

export const CHAT_STAGE_LABELS: Record<ChatStage, string> = {
  understanding: "Understanding your question…",
  searching: "Searching your documents…",
  reading: "Reading passages…",
  generating: "Writing…",
  verifying: "Checking citations…",
};

export const KIND_LABELS: Record<FileKind, string> = {
  pdf: "PDF",
  docx: "Word",
  txt: "Text",
  md: "Markdown",
  csv: "CSV",
  xlsx: "Excel",
};

export const PROVIDER_NAMES: Record<LlmProviderId, string> = {
  anthropic: "Claude",
  openai: "OpenAI",
  xai: "Grok",
  groq: "Groq",
  ollama: "Local model",
};

export const PROVIDER_STATE_LABELS: Record<ProviderState, string> = {
  ready: "Ready",
  not_configured: "Not set up",
  unavailable: "Unavailable",
  cooling_down: "Taking a short break",
  disabled_by_privacy: "Off (local-only mode)",
};

/** True while a version still needs the server to do work (poll for progress). */
export function isInFlight(version: VersionDTO | null | undefined): boolean {
  return !!version && (version.status === "uploading" || version.status === "queued" || version.status === "processing");
}

export function documentNeedsPolling(doc: DocumentDTO): boolean {
  return isInFlight(doc.pending) || isInFlight(doc.current);
}

/** The version whose state the card should show: a pending (newer) version wins. */
export function displayVersion(doc: DocumentDTO): VersionDTO | null {
  return doc.pending ?? doc.current;
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function pageRange(start: number | null, end: number | null): string | null {
  if (start == null) return null;
  if (end == null || end === start) return `p. ${start}`;
  return `pp. ${start}–${end}`;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "";
  return (first + last).toUpperCase();
}

export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? "";
}
