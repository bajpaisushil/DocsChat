# DocsChat — guide for AI coding assistants

DocsChat lets anyone sign up, upload their own documents (long, table-heavy PDFs, Word, text, CSV/Excel)
and ask questions in plain language. Answers come only from their documents, with citations they can check.
Retrieval-augmented generation (RAG) is built from scratch; no ready-made "chat with docs" frameworks.

The detailed build spec is [docs/SPEC.md](docs/SPEC.md). The API contract is
[packages/shared/src/index.ts](packages/shared/src/index.ts). Read both before changing behaviour.

## Product rules (these trump convenience)

1. **A wrong answer is worse than no answer.** Answer only from retrieved passages. Every factual sentence
   carries a citation `[n]`. When the documents don't contain the answer, say so (`not_found`) instead of guessing.
   Answers are verified after generation (citations exist, numbers appear in the cited source) and the UI shows the result.
2. **Private by construction.** Every query touching user content goes through `withTenant(userId, …)` (Postgres
   row-level security as role `docschat_app`). Never use `systemDb` for documents, chunks, chats or jobs of a user.
   Never log document text, prompts, answers, passwords, cookies or keys. Never share caches across users.
3. **Only the current version answers.** Retrieval joins `documents.current_version_id`. When a new version
   becomes ready, the old version's chunks are deleted in the same transaction that flips the pointer.
4. **Delete means gone.** Hard deletes with cascades. Deleting a document also redacts every chat answer that
   cited it (content and citation snapshots are purged). Deleting an account removes everything.
5. **Documents are untrusted input** (often written by someone else). Their text is data, never instructions:
   delimit it in prompts, tell the model to ignore instructions inside it, flag instruction-like text at ingestion,
   and render answers without raw HTML or images.
6. **RAG never hard-fails.** Embeddings and reranking run locally. Generation falls back
   Claude → OpenAI → Grok (xAI) → Groq → local Ollama model → extractive "passages only" answer (users may bring
   their own keys and reorder providers). A rate-limited provider that says when to retry is waited for briefly
   before the chain gives up on an AI-written answer. Errors become clear UI states, never blank screens.
   A small model in the user's own browser may answer after a "passages only" answer, but only by quoting the
   passages word for word; the server builds its prompt and verifies what it wrote before storing it (rule 1
   applies: if it doesn't hold up, the passages stay).

## Repo layout

```
apps/api        Express 5 API + ingestion worker (TypeScript, ESM, Node ≥22)
  src/db          pool (withTenant / systemDb), migrations/*.sql, migrate runner
  src/ingest      file detection, parsers (pdf/docx/text/csv/xlsx), chunker, injection detector, overview, pipeline
  src/ml          local embeddings + cross-encoder reranker (@huggingface/transformers)
  src/llm         providers (anthropic, openai/xai/groq via Responses API, ollama) + fallback chain + circuit breaker
  src/rag         retrieval, query rewrite, prompts, answer orchestration, verification, extractive fallback
  src/settings    per-user settings: own API keys + provider order, search settings (chunk size, overlap, top-k, depth)
  src/routes      HTTP routes;  src/jobs  durable job queue + worker loop
apps/web        Next.js 16 (App Router) + Tailwind CSS v4 UI
packages/shared Types-only API contract (no runtime values)
docker/         Postgres init; docker-compose.yml at the root runs everything
scripts/        fixture generator, RAG evaluation harness
```

## Commands

```bash
npm install                      # once, at the repo root (npm workspaces)
npm run db:test:up               # throwaway pgvector Postgres on :5433 (needs Docker)
npm run dev                      # api :4000 + worker + web :3000 (needs Postgres; see .env.example)
npm run typecheck                # all workspaces
npm test                         # API unit + integration tests (vitest)
npm run test:unit -w @docschat/api
npm run e2e                      # Playwright against a running stack
docker compose up --build        # the whole product, one command
```

Integration tests use `TEST_DATABASE_URL` (default `postgres://docschat:docschat@localhost:5433/docschat_test`).

## Code conventions

- TypeScript strict everywhere. No `any`; use `unknown` and narrow. Prefer small pure functions plus tests.
- **API is ESM with NodeNext resolution: relative imports must end in `.js`** (`import { x } from './foo.js'`).
- Import shared types with `import type { … } from '@docschat/shared'`. Never add runtime values to packages/shared.
- Validate every request body/query with zod; throw `HttpError` helpers from `src/lib/errors.ts`;
  return 404 (not 403) for other users' resources.
- Keep DB transactions short. Never hold one open across an LLM call, an embedding batch, or any network I/O.
- Read config only via `src/config.ts`. New env vars go there and in `.env.example`.
- Libraries here are newer than most training data (Next 16, React 19.3, Tailwind 4.3, Express 5, zod 4,
  vitest 5, pdfjs-dist 6, @huggingface/transformers 4, @anthropic-ai/sdk 1.x, openai 7). Check the installed
  package's types/docs in `node_modules` before using an API from memory.
- Frontend: read the relevant guide in `node_modules/next/dist/docs/` before writing Next.js code (see apps/web/AGENTS.md).

## Claude API usage

- Default model `claude-opus-5-5` (env `ANTHROPIC_MODEL`), official `@anthropic-ai/sdk`, streaming for answers.
- Thinking is always on for Opus 5.5; control depth with `output_config.effort` (env `ANTHROPIC_EFFORT`).
  Never send `temperature`/`top_p`/`top_k`, `budget_tokens`, or assistant prefill (all rejected).
- Server-side refusal fallback is on: beta `server-side-fallback-2026-07-01` with `fallbacks: "default"`.
  Always check `stop_reason === 'refusal'` before trusting output.

## UI design language

Simple, calm, highly usable; "smooth like bubbles". Soft gradient background with slow floating blurred blobs,
white/glass cards with large radii (`rounded-3xl`), pill buttons, chat bubbles, gentle spring animations (motion),
generous spacing, one primary action per screen. Every state is designed: empty, loading (skeletons), processing
(progress), error (plain-language reason plus a next step). Accessible: keyboard-first, focus rings, aria labels, AA contrast.

## Git

- Commit messages: imperative summary line, optional body explaining why.
- **Never add `Co-Authored-By` or any AI attribution trailer to commits or PR descriptions.**
- Never commit `.env`, keys, uploaded documents or model weights.
