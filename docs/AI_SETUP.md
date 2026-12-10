# How I used AI on this project

I built DocsChat with Claude Code inside a GitHub Codespace (Claude Opus 5.5 for most of it, Claude
Fable 5.2 for the last stretch). Claude wrote almost all of the code and the first drafts of the docs. My
part was deciding what to build, answering its questions, pushing on the things I cared about, and
checking what came back. This page shows the setup, the prompts I gave it, and where it got things wrong.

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
"Agents waiting in a queue" below).

### 7. Test it for real

> I added the Groq API key in .env, so you can test on that as well, properly.

**What it led to:** the first run of the whole app against a real model, and the most useful hours of the
project. Unit tests with fake providers had all passed. The real provider behaved differently in several
ways, described below.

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

### "Wait and retry" that could never succeed

My Groq key is on the free tier: 8,000 tokens a minute. Claude's first fix for rate limits was sensible on
paper: when the provider says "retry in N seconds", wait and try again instead of falling back to quoting
passages. It wrote the code and the tests, and they passed. Then it ran the evaluation with my key, and
every answer still came back as "passages only".

Three things were wrong, and only the real API could show them:

- Groq counts the *requested* output budget against the allowance. The app asked for up to 8,000 output
  tokens, so a request could never fit in an 8,000-token minute, however long it waited. Groq kept
  answering "retry in 1 second".
- After three rate-limit errors the circuit breaker paused the provider for a minute, in the middle of the
  wait that was supposed to fix things.
- The model writes citations as `【1】`, not `[1]`, whatever the prompt says. The answer checker saw no
  citations at all.

The fixes: a smaller output budget and a smaller prompt on the free tier, summaries moved to a second
model with its own allowance, rate limits no longer counted as failures, and citation brackets normalised
before checking. The next run answered 29 of 29 questions with the model.

There was a fourth mistake inside this one. Claude restarted the API to test the fix, but the old process
was still holding the port, so for a few minutes it was testing new code against the old server. An
"address already in use" line in the log gave it away.

### The test run that used up the model

With the evaluation passing, Claude ran the browser test. Its first question came back as "passages
only". Nothing in the code had changed.

The cause was the evaluation itself. Groq's free tier also has a daily allowance of 200,000 tokens per
model, and four evaluation runs had spent it. Groq's reply was now "try again in 21 minutes". The app was
built to wait a few seconds for a rate limit, not 21 minutes, so it gave up on the model and quoted
passages. That is the designed last resort, but it is not what someone with a working key should get.

It took a few minutes to see, for a plain reason: the log line for the failure did not say how long Groq
had asked to wait. Claude first suspected a side experiment of its own that was using the same key at the
same time. One direct request to Groq, printing the error text, settled it.

The fix: when a Groq model is out for longer than a short wait, the same question goes to the next Groq
model, which has its own daily allowance, and the app remembers for a few minutes which model is used up.
The log now records the wait. Without this I would have found out while recording the demo.

### A test that crashed, and the bug behind it

The first run of the browser test hung for three and a half minutes and then the tab crashed. The crash
was the small test machine running out of memory. Claude looked at the recorded frames anyway, and they
showed something else: the source panel was still open after the test had pressed Escape.

A quick click on a citation opened the source panel, and a moment later the citation's hover preview
opened as well, because its timer was already running. The first Escape closed the preview, the second
closed the panel. Anyone who clicks quickly would hit it. The fix is a few lines in the citation chip, and
the test now checks that one Escape is enough.

### A failing test that was the test's fault

After the fix, the evaluation reported the worst possible failure: after uploading version 2 of a policy,
an answer still mentioned the old $75 limit. That is the one thing the versioning feature must never do.

Before changing anything, Claude looked in the database. Version 1 had zero passages left and version 2
was current, so the product had done its job. The $75 came from somewhere else: the evaluation script
uploaded every file in the fixtures folder, including the folder's own README, which lists the old and new
figures side by side. The answer had quoted it, correctly, with a citation. The script now skips that file.
If Claude had "fixed" the product instead, it would have been chasing a bug that did not exist.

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
