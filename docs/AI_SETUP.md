# How I used AI on this project

I built DocsChat with Claude Code (mostly Claude Opus 5.5) inside a GitHub Codespace. Claude wrote almost
all of the code and the first drafts of the docs. My part was deciding what to build, answering its
questions, pushing on the things I cared about, and checking what came back. This page shows the setup,
the prompts I gave it, and where it got things wrong.

## The setup

**1. A rules file.** [CLAUDE.md](../CLAUDE.md) is loaded into every Claude session and every sub-agent.
It holds the six product rules that come straight from the brief (a wrong answer is worse than no answer,
private by construction, only the current version answers, delete means gone, documents are untrusted
input, RAG never hard-fails), the code conventions, and two rules I added along the way:

- Libraries here are newer than the model's training data, so it has to read the installed package's types
  or the live docs before using an API. This rule exists because of the mistake described below.
- No AI attribution in commits.

**2. Spec first, code second.** Before any feature code, Claude wrote [docs/SPEC.md](SPEC.md) (behaviour,
thresholds, error messages, route table) and a typed contract: the HTTP types in
[packages/shared](../packages/shared/src/index.ts) and one `types.ts` per backend module. It asked me about
the decisions it couldn't make alone: which API keys I'd provide, whether to push directly to main,
one-command Docker or a manual setup, and Postgres or MongoDB.

**3. Parallel agents, one module each.** With the contract fixed, the work was split across agents that
ran at the same time: PDF/Word/spreadsheet parsing, chunking and summaries, local embedding models, the LLM
fallback chain, retrieval and answer checking, the Express API, and the Next.js UI. Every agent got the same
ground rules:

- edit only your own folders, and code against the contract instead of other people's half-written files
- never use a library API from memory; read it in `node_modules` first
- finish with zero TypeScript errors, zero ESLint warnings and passing tests for your own files
- report every assumption that turned out wrong (those reports fed the section at the bottom)

**4. One session to integrate.** The main session wired the modules together, ran the full typecheck, lint
and test suites, built the Docker images, and ran the end-to-end evaluation in
[scripts/eval](../scripts/eval/run-eval.ts) against the running app.

## My prompts

These are the prompts that shaped the project, in the order I gave them. I fixed typos and nothing else.
Short status questions ("how long?") are left out.

### 1. The brief, plus what I care about

I pasted the assignment text and added:

> Make sure the prompts are properly formatted when you put them in the README, so they stand out, and
> Claude must not show up in git as a contributor. Make sure the UI is very good, and RAG should never
> fail. I mean: allow installing a local LLM to use in case the API LLM fails. Handle edge cases like these.

**What it led to:** the fallback chain (Claude → OpenAI → Grok → a local Ollama model → quoting the
matching passages with no model at all), the "install a local model" button in Settings, and the
no-attribution rule in CLAUDE.md.

### 2. Keep the UI simple

> Make sure it's highly usable without a complex UI/UX, and make the UI/UX very smooth, like bubbles,
> so it attracts people.

**What it led to:** the "UI design language" section in CLAUDE.md: one primary action per screen, soft
rounded cards and chat bubbles, gentle motion, and a designed state for empty, loading, processing and error.

### 3. Database and deployment

> And use MongoDB? Also deploy on Vercel once done.

Claude recommended Postgres with pgvector instead, and I agreed. One database gives relational data, vector
search, full-text search and row-level security together, and row-level security is what keeps one user's
documents invisible to another at the database level. For Vercel it designed chunked uploads (to stay
under the request size limit) and a job runner that works without a long-running worker.

### 4. No loose ends in the code

> Make sure TypeScript and lint are 100% correct.

**What it led to:** a hard gate. `npm run typecheck` and `npm run lint` must pass with zero errors and zero
warnings in every workspace before anything counts as done. Every agent had to meet it for its own files.

### 5. Bring your own key

> Allow users to enter their own API keys too, for high customizability?

> Also allow Grok.

**What it led to:** an "Advanced" section in Settings where a user can add their own Claude, OpenAI, Groq
or Grok key, pick a model and reorder the providers. Keys are encrypted at rest, tested before saving, and only
the last four characters are ever shown again.

### 6. Speed

> Be fast, and push to main before testing everything again.

> Do it fast? Use multiple agents?

**What it led to:** commits pushed at each milestone, and a change in how the agents were scheduled (see
the second mistake below).

## Where the AI was wrong

### The backup model that no longer existed

Claude's first plan used `gpt-5-mini` through OpenAI's Chat Completions API as the backup for when Claude
is unavailable. That was current in its training data. Before writing the provider it checked OpenAI's live
model page, and the plan was out of date twice over: the current models are the `gpt-6.x` family, and the
Responses API is now the main interface. The xAI docs had moved too, with different model names.

Why this mattered: the backup provider only runs when the primary one has already failed. A wrong model id
there would have passed every normal test and then broken the "never fail" chain at the exact moment it was
needed.

How it was caught and what changed:

- The defaults were corrected (`gpt-6.2-sol`, `grok-4.7`), and OpenAI and Grok now share one adapter
  written against the Responses API types in the installed SDK.
- CLAUDE.md got the rule "check the installed package's types or docs before using an API from memory",
  and every agent was told the same thing.
- Saving a user's own key makes a small real request first, so a bad key or model name is reported in
  Settings instead of surfacing in the middle of an answer.
- A stray `gpt-5-mini` was still sitting in an example in the spec. A later search for old model names
  found it.

### Smaller ones

- **Grok or Groq.** I wrote "also allow grok", and Claude built a provider for xAI's Grok. The key I had
  was for Groq, a different company. It came out as soon as I added the key: Claude's first step was a
  small live request, xAI rejected the key, and the `gsk_` prefix showed whose it was. Groq then became its
  own provider with the right label, and it was tested against the real API before anything else was built
  on it.
- **An 8.6 GB surprise.** The Docker setup first used the official Ollama image for the local model. Pulling
  it showed it was 8.6 GB, because it ships GPU libraries. That is a lot to download for an optional
  fallback, so the project now builds a CPU-only runtime image instead.
- **Agents waiting in a queue.** The first run put five backend modules into one workflow that runs two
  agents at a time, so three modules sat idle behind the other two. I asked why it was slow and whether it
  could use more agents. It moved the three waiting modules into their own parallel runs.
