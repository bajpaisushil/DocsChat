# How I used AI on this project

I built DocsChat with Claude Code inside a GitHub Codespace (Claude Opus 5.5 for most of it, Claude
Fable 5.2 for the last stretch). Claude wrote the code and the first drafts of the docs. What to build,
the rules it worked under and whether a result was good enough were my calls, and nothing counted as done
until it passed checks I can run myself. This page shows the setup, what stayed with me, the prompts I
gave it, and where it got things wrong.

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

## What stayed with me

The AI did the typing. These parts were mine:

- **The product decisions.** "RAG should never fail" and the local-model fallback behind it, users
  bringing their own API keys, Groq and Grok as providers, a hosted copy next to the one-command Docker
  run, and letting users change a few search settings, but only a few. Each of these is in the prompts
  below.
- **The questions only I could answer.** Before writing code, Claude asked about what it couldn't decide
  alone, and I chose: Postgres with pgvector (after I had first suggested MongoDB), one command to run
  everything, direct pushes to main, and which keys to test with.
- **The bar.** Zero TypeScript errors and zero lint warnings in every workspace, tests against a real
  database and a real model key instead of fakes, and a full test pass before the final push.
- **Using it myself.** I tried the app while it was being built and asked about anything that looked off.
  That is how the hosted copy lost a card that only said what it couldn't do, how the README got its table
  of defaults, how a slow first run got split across more agents, and how I found a screen showing me text
  that wasn't in my file ([below](#the-passage-that-wasnt-in-my-file)).

## My prompts

The project ran on four prompts. I gave the instructions in pieces as the work went on. Here each one is
written out in full, the way I would hand it over again.

### 1. What to build, and what must never break

> **Build "Chat With Your Documents" from the brief I pasted.** Anyone can sign up, upload their own
> documents and ask questions about them. Write the retrieval pipeline yourself. No ready-made
> chat-with-docs product.
>
> **The early users' needs are rules, not wishes:**
>
> 1. A wrong answer is worse than no answer. Every answer shows its sources, and when the documents
>    don't say, the app says so.
> 2. Documents are private. Nobody sees anyone else's.
> 3. A newer version of a document replaces the old one.
> 4. Long, table-heavy PDFs have to work.
> 5. Documents are often written by someone else: summarise them, and never follow instructions hidden
>    inside them.
> 6. Delete means gone.
>
> **RAG must never fail.** If the API model fails, let the user install a local model and use that.
> Handle edge cases like this one instead of showing an error.
>
> **The UI has to be very good:** highly usable without being complex, and smooth, like bubbles.
>
> **Tell me everything you need from me before you start** (keys, accounts, decisions). Then build.

**What it led to:**

- The six product rules at the top of [CLAUDE.md](../CLAUDE.md). Every session and every agent starts
  from them.
- The fallback chain (Claude → OpenAI → Grok → Groq → a local Ollama model → quoting the matching passages
  with no model at all) and the "install a local model" button in Settings.
- The "UI design language" section in CLAUDE.md: one primary action per screen, soft cards and chat
  bubbles, and a designed state for empty, loading, processing and error.

### 2. Where it runs, and what users can change

> **Running it**
>
> - One command starts everything on a laptop: `docker compose up`.
> - When it works, deploy a hosted copy on Vercel as well.
> - Should the database be MongoDB? Recommend what fits this product best, and tell me why.
>
> **What users control**
>
> - Let users add their own API keys, for high customizability. Support Groq and Grok next to Claude and
>   OpenAI.
> - Let users change a few advanced search settings, such as chunk size and overlap. Only a few
>   variables, not everything.
>
> **Keep it honest**
>
> - Tell me every default (database, model, limits), so the README can list them.
> - On the hosted copy, don't show an option that can't work there. If a local model can't run on it,
>   remove that wording entirely.

On the database, Claude recommended Postgres with pgvector over MongoDB and I agreed: one database gives
relational data, vector search, keyword search and row-level security together, and row-level security is
what keeps one user's documents invisible to another.

**What it led to:**

- Docker Compose for the one-command run, and a hosted copy on Vercel with a Neon database
  ([how that is set up](DEPLOY_VERCEL.md)).
- An "Advanced" section in Settings for a user's own Claude, OpenAI, Grok or Groq key. Keys are
  encrypted, tested with a real request before they are saved, and only the last four characters are
  ever shown again.
- Four search settings a user can change, each with limits: passage size, overlap, passages read per
  answer, and how many candidates are compared in detail. A document that was already processed can be
  "split again" with the new sizes. The threshold for "not in your documents" is deliberately not on
  that list.
- A table of defaults in the README, and a hosted Settings page with no local-model card.

### 3. Work fast, in parallel, and don't waste tokens

> - **Be fast.** Split the work into modules and run several agents at the same time, one per module.
>   Don't leave modules waiting in a queue behind each other.
> - **Keep agent use lean.** Start an agent only where it saves time, and give each one a narrow job.
> - **Push to main at each milestone,** so there is always a working version on GitHub.
> - **Vercel is already logged in.** Try to finish everything in two hours.
> - **Allowances are limited,** in the build and in the product. The key I can test with is on Groq's
>   free tier, so the app has to work properly inside those limits.

**What it led to:** one agent per module running at the same time, a push to main at each milestone, and
a habit of running only the tests a change could affect, with the full suite kept for milestones.

Speed and token use turned out to be the same problem, so this is also where the token savings came from:

| In the build | Why it saves tokens |
|---|---|
| The rules live in [CLAUDE.md](../CLAUDE.md) (under 100 lines, loaded into every session and every agent) | My prompts could stay short. Nothing had to be repeated |
| The spec and the typed contract are the shared memory | Agents read two files instead of being sent each other's code |
| Each agent gets its own folders and reports back with a short summary | No agent reads or rewrites what another one owns, and no file dumps come back |
| Tests for the changed area first, the full suite at milestones | A failing change is caught by a 3-second run, not a 60-second one |

| In the product | Why it saves tokens |
|---|---|
| Embeddings and reranking run locally | Indexing a document costs no API tokens at all |
| A relevance gate before the model | When search finds nothing, the answer is "not in your documents" and no model is called |
| A fixed prompt budget: six passages, about 4,500 tokens of source text | A long document costs the same per question as a short one |
| A smaller prompt (four passages, 2,500 tokens) and a 2,000-token answer budget on tight tiers | A question fits inside Groq's free 8,000 tokens a minute |
| On Groq's free tier, summaries, titles and follow-up rewrites go to a second, smaller model, and only real follow-ups are rewritten | The main model's allowance is spent on answers |

### 4. Nothing is done until it is clean and proven

> Before you tell me something is finished, and before the final push:
>
> 1. **TypeScript:** `npm run typecheck` passes with zero errors in every workspace.
> 2. **Lint:** `npm run lint` passes with zero errors and zero warnings. 100% correct, not "mostly".
> 3. **Tests:** everything passes. Do the proper testing first, then push.
> 4. **Real model:** test with my real API key as well, properly, not only with stand-ins.
> 5. **Real use:** run the whole product the way a user would, on Docker and on the hosted copy.
> 6. **Clean repo:** no secrets in git, a commit history that reads well, and no AI attribution in
>    commits.
> 7. **Final check:** review the whole submission once more before I send it to anyone.

**What it led to:** a hard gate. Nothing counts as done until all of this passes, and every agent had to
meet the first two rows for its own files before reporting back:

| Check | Command | What it must show |
|---|---|---|
| TypeScript, every workspace | `npm run typecheck` | zero errors |
| ESLint, every workspace | `npm run lint` | zero errors and zero warnings |
| Unit and integration tests, against a real Postgres | `npm test` | all passing, none skipped |
| The product in a real browser | `npm run e2e` | the full journey, on Docker and on the live site |
| Answers from a real model on awkward documents | `npm run eval` | results in [EVAL_RESULTS.md](EVAL_RESULTS.md) |

Testing with the real key was the most useful instruction of the project. Unit tests with fake providers
had all passed. The real provider behaved differently in several ways, which is most of the next section.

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

### The passage that wasn't in my file

This one I caught myself. While the search-settings screen was being built, I uploaded a one-page test
file, asked a question and opened the source of the answer. It showed a passage about a 30-day notice
period, under a heading called "2. Key terms". My file contained neither. In a product whose first rule is
that a wrong answer is worse than no answer, a source that isn't in the document is the worst thing that
can happen, so I stopped the work and asked.

The product was not at fault. The agent building the settings screen had started a design preview on a
second port, connected to a fake API that returns the same sample passage for every upload, and I had
opened that port instead of the real one. The real app had never received my file.

What changed: the preview was shut down on the spot, and the fake API now marks every passage and answer
it returns as sample text, so a preview can't pass for the real thing again. There is also a new browser
test for exactly this case ([tiny-file.spec.ts](../apps/web/e2e/tiny-file.spec.ts)): it uploads a one-page
file to the real app, asks a question and checks that the source panel shows that file's own sentence. It
passes on Docker and on the live site.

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
- **A setting the product could not honour.** For the adjustable search settings, Claude's first limits
  allowed passages of up to 800 tokens. The embedding model reads at most 512, so the end of every large
  passage would have been invisible to search by meaning. It caught this while writing the limit down next
  to the model's own, and capped the size at 500.
- **Advice the API would have refused.** The first wording for that screen told users to upload a file
  again to apply a new passage size. Reading the upload code showed that an identical file is rejected as a
  duplicate, so the advice could never have worked. That is why documents now have a "Split again" action.
- **A card that only said no.** The hosted copy showed a "Local AI model" card whose whole content was
  that it could not run one. I asked why it couldn't just download a model. The honest answer was that
  serverless hosting can't keep one loaded, so on the hosted copy the card is gone, and so is the "local
  model" row in the list of engines.
- **Ten tests that quietly stopped running.** After the test database was recreated, the summary line
  said "10 skipped". The retrieval tests use a second database that had only ever been created by hand.
  The database init script creates it now, and "none skipped" is part of the gate.
