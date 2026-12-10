"use client";

import type { DocumentDTO } from "@docschat/shared";
import { ArrowUp, Check, ChevronDown, FileText, Library, Search, Square } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const MAX_LENGTH = 4000;

export function Composer({
  onSend,
  onStop,
  streaming,
  disabled = false,
  placeholder = "Ask a question about your documents…",
  scope,
  onScopeChange,
  documents,
  autoFocus = false,
}: {
  /** Return false (or resolve false) to keep the text, e.g. when sending failed. */
  onSend: (text: string) => boolean | void | Promise<boolean>;
  onStop?: () => void;
  streaming: boolean;
  disabled?: boolean;
  placeholder?: string;
  scope: string[] | null;
  onScopeChange: (scope: string[] | null) => void;
  documents: DocumentDTO[];
  autoFocus?: boolean;
}) {
  const [value, setValue] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Auto-grow: measure after every change (capped by max-height, then it scrolls).
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [value]);

  const trimmed = value.trim();
  const canSend = !!trimmed && !streaming && !disabled && trimmed.length <= MAX_LENGTH;

  const submit = () => {
    if (!canSend) return;
    const result = onSend(trimmed);
    if (result instanceof Promise) {
      setValue("");
      void result.then((ok) => {
        if (!ok) setValue((current) => current || trimmed);
      });
    } else if (result !== false) {
      setValue("");
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    submit();
  };

  const nearLimit = value.length > MAX_LENGTH * 0.9;

  return (
    <form onSubmit={onSubmit} className="mx-auto w-full max-w-3xl" aria-label="Ask a question">
      <div
        className={cn(
          "rounded-[1.75rem] border border-white/90 bg-white/85 p-2 shadow-float backdrop-blur-xl transition-shadow duration-300",
          "focus-within:shadow-[0_2px_6px_rgb(37_26_80/0.05),0_24px_48px_-16px_rgb(37_26_80/0.22),0_0_0_4px_rgb(126_102_242/0.12)]",
        )}
      >
        <label htmlFor="composer" className="sr-only">
          Your question
        </label>
        <textarea
          id="composer"
          ref={textareaRef}
          rows={1}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          disabled={disabled}
          autoFocus={autoFocus}
          maxLength={MAX_LENGTH + 200}
          aria-describedby="composer-hint"
          className="scrollbar-thin block max-h-[220px] min-h-[48px] w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-[15px] leading-relaxed text-ink-900 placeholder:text-ink-400 focus-visible:outline-none disabled:opacity-60"
        />
        <div className="flex items-center gap-2 pl-1">
          <ScopePicker scope={scope} onChange={onScopeChange} documents={documents} />
          <span id="composer-hint" className="ml-auto hidden text-xs text-ink-400 md:inline">
            {nearLimit ? (
              <span className={cn(value.length > MAX_LENGTH && "font-semibold text-rose-600")}>
                {value.length} / {MAX_LENGTH}
              </span>
            ) : (
              <>
                <kbd className="font-sans font-semibold text-ink-500">Enter</kbd> to send ·{" "}
                <kbd className="font-sans font-semibold text-ink-500">Shift + Enter</kbd> for a new line
              </>
            )}
          </span>
          {streaming ? (
            <Tooltip content="Stop answering">
              <button
                type="button"
                onClick={onStop}
                aria-label="Stop answering"
                className="ml-auto grid size-10 shrink-0 place-items-center rounded-full bg-ink-900 text-white shadow-soft transition hover:bg-ink-700 active:scale-95 md:ml-0"
              >
                <Square className="size-3.5 fill-current" />
              </button>
            </Tooltip>
          ) : (
            <button
              type="submit"
              disabled={!canSend}
              aria-label="Send question"
              className={cn(
                "ml-auto grid size-10 shrink-0 place-items-center rounded-full transition-all duration-200 active:scale-95 md:ml-0",
                canSend
                  ? "bg-brand-gradient text-white shadow-glow-sm hover:shadow-glow"
                  : "cursor-not-allowed bg-ink-100 text-ink-400",
              )}
            >
              <ArrowUp className="size-5" strokeWidth={2.4} />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}

/** "All documents ▾" pill → pick which documents to search. */
export function ScopePicker({
  scope,
  onChange,
  documents,
}: {
  scope: string[] | null;
  onChange: (scope: string[] | null) => void;
  documents: DocumentDTO[];
}) {
  const [query, setQuery] = useState("");
  const selectable = useMemo(() => documents.filter((d) => d.current), [documents]);
  const selected = useMemo(() => new Set(scope ?? []), [scope]);
  const known = selectable.filter((d) => selected.has(d.id));
  const visible = query
    ? selectable.filter((d) => d.title.toLowerCase().includes(query.trim().toLowerCase()))
    : selectable;

  const label =
    scope === null || known.length === 0
      ? "All documents"
      : known.length === 1
        ? known[0].title
        : `${known.length} documents`;

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next.size === 0 ? null : [...next]);
  };

  return (
    <Popover onOpenChange={(open) => (open ? undefined : setQuery(""))}>
      <PopoverTrigger
        className={cn(
          "inline-flex h-9 max-w-[60vw] items-center gap-1.5 rounded-full px-3 text-[13px] font-semibold transition sm:max-w-[18rem]",
          scope === null || known.length === 0
            ? "bg-ink-100/80 text-ink-600 hover:bg-ink-100"
            : "bg-brand-50 text-brand-700 ring-1 ring-inset ring-brand-200 hover:bg-brand-100",
        )}
        aria-label={`Search in: ${label}. Change`}
      >
        {scope === null || known.length === 0 ? <Library className="size-4 shrink-0" /> : <FileText className="size-4 shrink-0" />}
        <span className="truncate">{label}</span>
        <ChevronDown className="size-3.5 shrink-0 opacity-70" />
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-80 max-w-[calc(100vw-1.5rem)] p-2">
        <p className="px-2.5 pb-2 pt-1.5 text-xs font-semibold text-ink-400">Search in</p>
        <button
          type="button"
          onClick={() => onChange(null)}
          className={cn(
            "flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left text-sm font-medium transition hover:bg-brand-50",
            scope === null || known.length === 0 ? "text-brand-800" : "text-ink-700",
          )}
          aria-pressed={scope === null || known.length === 0}
        >
          <span className="grid size-8 place-items-center rounded-xl bg-brand-gradient text-white shadow-glow-sm">
            <Library className="size-4" />
          </span>
          <span className="flex-1">
            All documents
            <span className="block text-xs font-normal text-ink-500">{selectable.length} ready to search</span>
          </span>
          {scope === null || known.length === 0 ? <Check className="size-4 text-brand-600" /> : null}
        </button>
        {selectable.length > 6 ? (
          <div className="relative mx-1 mt-2">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find a document"
              aria-label="Find a document"
              className="h-9 w-full rounded-xl border border-ink-200 bg-white pl-9 pr-3 text-sm outline-none focus-visible:border-brand-400 focus-visible:ring-4 focus-visible:ring-brand-500/15"
            />
          </div>
        ) : null}
        <div className="mt-1.5 max-h-64 overflow-y-auto scrollbar-thin" role="group" aria-label="Documents">
          {visible.length === 0 ? (
            <p className="px-3 py-4 text-center text-sm text-ink-500">
              {selectable.length === 0 ? "No documents are ready yet." : "No documents match."}
            </p>
          ) : (
            visible.map((doc) => {
              const checked = selected.has(doc.id);
              return (
                <button
                  key={doc.id}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  onClick={() => toggle(doc.id)}
                  className="flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left text-sm transition hover:bg-ink-50"
                >
                  <span
                    className={cn(
                      "grid size-5 shrink-0 place-items-center rounded-md border transition",
                      checked ? "border-brand-500 bg-brand-500 text-white" : "border-ink-300 bg-white",
                    )}
                  >
                    {checked ? <Check className="size-3.5" strokeWidth={3} /> : null}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-medium text-ink-800">{doc.title}</span>
                </button>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
