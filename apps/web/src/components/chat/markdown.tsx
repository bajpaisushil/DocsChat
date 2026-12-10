"use client";

import type { CitationDTO } from "@docschat/shared";
import { createContext, memo, useContext, useMemo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { parseMarkerProperty, remarkCitations } from "@/lib/citations";
import { CitationChip } from "./citation-chip";

/**
 * Markdown for answers and passages. Documents are untrusted, so: raw HTML is dropped,
 * images are never rendered and links are shown as plain text (no href at all).
 */

interface CitationLookup {
  byMarker: Map<number, CitationDTO>;
  onOpen: (citation: CitationDTO) => void;
}

const CitationContext = createContext<CitationLookup | null>(null);

const noUrls = () => null;
const disallowed = ["img"];
const answerPlugins = [remarkGfm, remarkCitations];
const passagePlugins = [remarkGfm];

function CiteMarkers({ markers }: { markers: number[] }) {
  const lookup = useContext(CitationContext);
  const known = lookup ? markers.map((m) => lookup.byMarker.get(m)).filter((c): c is CitationDTO => !!c) : [];
  if (!lookup || known.length === 0) return <>{markers.map((m) => `[${m}]`).join("")}</>;
  return (
    <>
      {known.map((citation) => (
        <CitationChip key={citation.marker} citation={citation} onOpen={() => lookup.onOpen(citation)} />
      ))}
    </>
  );
}

const components: Components = {
  a: ({ children }) => <span className="md-link">{children}</span>,
  table: ({ children }) => (
    <div className="table-wrap scrollbar-thin">
      <table>{children}</table>
    </div>
  ),
  cite: ({ node }) => <CiteMarkers markers={parseMarkerProperty(node?.properties?.dataMarkers)} />,
};

export const AnswerMarkdown = memo(function AnswerMarkdown({
  text,
  citations,
  onOpenCitation,
  streaming = false,
}: {
  text: string;
  citations: CitationDTO[];
  onOpenCitation: (citation: CitationDTO) => void;
  /** Show a soft blinking caret after the last word. */
  streaming?: boolean;
}) {
  const lookup = useMemo<CitationLookup>(
    () => ({ byMarker: new Map(citations.map((c) => [c.marker, c])), onOpen: onOpenCitation }),
    [citations, onOpenCitation],
  );
  return (
    <CitationContext value={lookup}>
      <div className={streaming ? "prose-chat streaming-caret" : "prose-chat"}>
        <Markdown
          remarkPlugins={answerPlugins}
          components={components}
          skipHtml
          disallowedElements={disallowed}
          urlTransform={noUrls}
        >
          {text}
        </Markdown>
      </div>
    </CitationContext>
  );
});

/** A source passage (tables render as tables). No citation transform: it's document text. */
export const PassageMarkdown = memo(function PassageMarkdown({ text }: { text: string }) {
  return (
    <div className="prose-chat">
      <Markdown
        remarkPlugins={passagePlugins}
        components={components}
        skipHtml
        disallowedElements={disallowed}
        urlTransform={noUrls}
      >
        {text}
      </Markdown>
    </div>
  );
});
