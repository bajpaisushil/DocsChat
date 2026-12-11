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

### 1. Build the whole product

> **Build "Chat With Your Documents" end to end, from the brief I pasted.** Anyone can sign up, upload
> their own documents and ask questions about them in plain language. Write the retrieval pipeline
> yourself (parsing, chunking, embeddings, search, reranking, answer checking). No ready-made
> chat-with-docs product.
>
> **Stack:** TypeScript everywhere. Next.js with Tailwind for the web app, Express for the API, Postgres
> with pgvector for the data. One command has to start all of it: `docker compose up`.
>
> **The early users' needs are rules, not wishes:**
>
> 1. A wrong answer is worse than no answer. Answer only from the user's documents, show the source of
>    every claim, and say so when the documents don't have the answer.
> 2. Documents are private. Nobody sees anyone else's.
> 3. A newer version of a document replaces the old one.
> 4. Long, table-heavy PDFs have to work.
> 5. Documents are often written by someone else: summarise each one, and never follow instructions
>    hidden inside it.
> 6. Delete means gone.
>
> **Settings users control:**
>
> - Their own API keys, for high customizability. Support Claude, OpenAI, Grok and Groq.
> - A few advanced search settings, such as chunk size and overlap. Only a few variables, not everything.
> - A local model for people with no key. Two kinds: one the server runs (Ollama, installed from
>   Settings), for whoever runs the whole thing in Docker, and a small one that runs in the user's own
>   browser, so the hosted site has a local option too. I have run a model in the browser before, in
>   another project of mine, with transformers.js.
>
> **UI:** very good. Highly usable without being complex, and smooth, like bubbles.
>
> **How to work:** tell me everything you need from me before you start (keys, accounts, decisions). Then
> split the work into modules and run agents in parallel, one per module, and keep agent use lean.

On the database I had first suggested MongoDB. Claude recommended Postgres with pgvector and I agreed: one
database gives relational data, vector search, keyword search and row-level security together, and
row-level security is what keeps one user's documents invisible to another.

**What it led to:**

- The six product rules at the top of [CLAUDE.md](../CLAUDE.md). Every session and every agent starts
  from them.
- A spec and a typed API contract written before any feature code, then one agent per module working at
  the same time.
- An "Advanced" section in Settings for a user's own Claude, OpenAI, Grok or Groq key. Keys are
  encrypted, tested with a real request before they are saved, and only the last four characters are
  ever shown again.
- Four search settings a user can change, each with limits: passage size, overlap, passages read per
  answer, and how many candidates are compared in detail. A document that was already processed can be
  "split again" with the new sizes. The threshold for "not in your documents" is deliberately not on
  that list.
- Two local models. The Ollama one is installed from Settings and is part of the server's chain. The
  browser one (Qwen2.5 0.5B on transformers.js, about 0.5 GB) is also installed from Settings, runs on
  the user's device, and works on the hosted site. I decided where it sits: not in the server's chain,
  only after the chain has ended in quoted passages, and with the server checking what it wrote before
  anything is stored. A model that small is the one most likely to get a citation or a figure wrong.
- The "UI design language" section in CLAUDE.md: one primary action per screen, soft cards and chat
  bubbles, and a designed state for empty, loading, processing and error.

### 2. Handle the edge cases

> **RAG must never fail.** Go through the edge cases and handle every one of them, so a user never ends
> up with an error or a blank screen:
>
> - **The AI model fails** (down, out of credit, rate limited). Try the next provider. If none is left,
>   use the local model the user installed. With no model at all, show the matching passages with their
>   sources.
> - **The model in the browser gets it wrong.** It is tiny. Check its answer like any other, and if it
>   doesn't hold up, keep the passages.
> - **A free-tier key.** The key I test with is on Groq's free tier. The app has to work properly inside
>   those limits.
> - **The documents don't have the answer.** Say so. Never guess.
> - **Awkward files.** Long PDFs full of tables, spreadsheets, and a file of a single page.
> - **Instructions hidden inside a document.** They are text, never commands.
> - **A newer version is uploaded.** From that moment only the new version answers.
> - **Something is deleted.** It is gone everywhere, including answers that quoted it.
> - **The hosted copy can't do something** (it can't run a model on the server). Don't show that option
>   there at all.

**What it led to:**

- The fallback chain: Claude → OpenAI → Grok → Groq → a local Ollama model → quoting the matching passages
  with no model at all. Settings has an "install a local model" button.
- The browser model may only quote. Its answer replaces the passages only if every sentence is in the
  passage it cites, word for word. If not, the passages stay and the screen says why. How it got that
  strict is [below](#the-browser-model-that-wrote-closed-for-open).
- On Groq's free tier the app sends a smaller prompt, waits the few seconds a rate limit asks for, and
  moves on to the next Groq model when one has used up its day.
- A relevance check before the model is called. When search finds nothing good enough, the answer is
  "not in your documents".
- Instruction-like text is flagged when a document is processed, and document text reaches the model as
  quoted data.
- The old version's passages are deleted in the same database transaction that makes the new version
  current.
- Deleting a document also removes every answer that cited it.
- The hosted copy shows no server-side local-model card, only the model in the browser.

### 3. Check cleanliness

> **Nothing is done until it is clean.** Before you tell me something is finished:
>
> 1. **TypeScript:** `npm run typecheck` passes with zero errors in every workspace.
> 2. **Lint:** `npm run lint` passes with zero errors and zero warnings. 100% correct, not "mostly".
> 3. **Tests:** everything passes. Test with my real API key as well, properly, not only with stand-ins.
> 4. **Real use:** go through the whole product in a browser, the way a user would.
> 5. **Repo:** no secrets in git, a commit history that reads well, and no AI attribution in commits.
> 6. **Docs:** the README and these notes read like a person wrote them, with the prompts formatted so
>    they stand out.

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
had all passed. The real provider behaved differently in several ways, which is most of the section on
where the AI was wrong.

### 4. Deploy on Vercel, then push

> **Deploy a hosted copy on Vercel** (the CLI is already logged in), next to the Docker version.
>
> 1. Use a managed Postgres for it.
> 2. Test the live site the same way as the local one.
> 3. Do a final check of the whole submission. Is it ready to show in an interview?
> 4. **Push to main only after all of that passes.** Then give me the links, ready to send.

**What it led to:** a hosted copy on Vercel with a Neon database ([how that is set up](DEPLOY_VERCEL.md)),
the same browser tests run against the live site, and a final push made after they passed.

## Keeping token use down

I asked for speed and for lean agent use. Speed and token use turned out to be the same problem, so the
savings came from the same choices:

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

### The tax guide that was read as one big table

This one came from a question of mine. Every test so far had used documents the project generates
itself, so before sending it in I asked whether it had been tested with a real PDF. It had not. Claude
then ran two public ones through the app: a 15-page research paper with dense results tables, and the
IRS's 142-page tax guide for 2025. It asked ten questions and looked up the right answers in the PDFs
with a separate tool first.

The first run was not good enough. Five of the eight answerable questions were right and the two
unanswerable ones were refused, but two answers that were in the guide came back as "not in your
documents", and one came back wrong with a "verified" badge: $1,350 for the extra standard deduction at
65. A cited wrong answer is the one failure this product is built to avoid.

The cause was the layout. The guide is set in three columns, and its index in four. The parser only
knew two-column pages, so it had read 126 of the 142 pages as tables and put the first line of each
column into one row, the second lines into the next, and so on. The model was reading three sentences
shuffled together, and the number check passed because $1,350 really was in the cited "table".

What changed: the parser now finds every gutter on a page, including on the pages that open a chapter,
where an introduction runs across two of the three columns. A bullet in one column is no longer glued to
a sentence in another. On the same ten questions the $1,350 is gone and the child tax credit, which was "not in your
documents" before, is answered from page 111. The count of fully right answers is still five of eight,
though, and I'd rather say why than round it up. One of the three that are left is a miss in the safe
direction: a parameter count in the paper's results table, whose header row the parser loses. The run
also showed a false alarm in the answer check ("100 000 steps", written with a thin space, was read as
two numbers), which is fixed as well.

The second I nearly counted as fixed. The $1,350 was gone and the new answer was "verified", from a
page that now read as clean prose. Checking it against the PDF showed it answers a different question.
The extra standard deduction at 65 is $2,000 ($1,600 if married), in a worksheet that says "born before
January 2, 1961". The search did not connect that with "65" and brought back the rule next to it, a new
$6,000 deduction for seniors, and the model answered with that.

The third is the filing deadline. The guide says April 15, 2026 in several places. The search ranked a
passage about next year's return above them, and the answer came back as "April 15, 2027, for the 2026
return".

Nothing in either answer is invented and every figure is in the cited passage, which is all "verified"
promises. They are still not the answers to my questions, and the README says so.

### The browser model that wrote "closed" for "open"

The model in the browser was built with the same check as every other model, plus one rule: a figure it
gives has to be in the passage it cites. Then Claude ran the real 0.5B model on a handful of passages
instead of a scripted stand-in. Asked when an office is open, with the passage "The Lisbon office is open
from 9:30 to 17:45 on weekdays", it wrote: "Lisbon office is closed from 9:30 to 17:45 on weekdays."
Both times are in the source. With a citation on the end, that sentence would have been stored as an
answer. In other runs it invented a parking fee and a standard deduction of $1,090.

No check of numbers catches a changed word, and a model this size cannot be trusted with wording. So the
rule became quotes only: every sentence has to be in the cited passage word for word, or the passages
stay. The prompt now asks the model to copy the sentence, not to write one.

What the tests then showed is not flattering, and the README says it too. On a CPU, with the smallest
copy of the model, none of the answers passed the new check (two runs also ran out of memory on my
8 GB dev machine). The copy that runs on a graphics chip is better quantised, and I had no machine to
measure it. The feature stays because it is optional and off by default, and because the worst it can now
do is leave the passages where they were.

Running it inside the real app, not only on a test page, found two more things. The first install
stopped with "The download was interrupted": the model's WebAssembly runtime was being fetched from a
public CDN, and that request timed out. The runtime is now copied into the web app at build time and
served from the same site. And in a private window the browser lets the 0.5 GB download through and then
refuses to store it, so the model was "installed" until the next reload. The first fix for that was too
strict: it refused the install whenever the files could not be found afterwards, and I got that refusal
in my own browser, where another project of mine loads the same model without complaint. The model was
loaded and usable. So now the install succeeds and works in that tab either way, and the card says when
the files were not kept and a reload will need a new install.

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
