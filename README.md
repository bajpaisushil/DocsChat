# DocsChat

Sign up, upload your own documents, and ask questions about them. Answers come only from your
documents, every claim carries a citation you can open, and when the documents don't say, the app says so
instead of guessing.

This is my take-home for the "Chat With Your Documents" brief. The retrieval pipeline is written from
scratch (parsing, chunking, embeddings, hybrid search, reranking, answer checking). No LangChain, no
ready-made chat-with-docs product.

- **Stack:** TypeScript everywhere. Next.js 16 + Tailwind CSS 4 (web), Express 5 (API and worker),
  Postgres 17 with pgvector.
- **Models:** embeddings and reranking run locally inside the API. Answers are written by Claude, with
  OpenAI, Grok (xAI), Groq, a local Ollama model and a no-model "passages only" mode as fallbacks.

**Try it: https://docschat-web.vercel.app** Sign up with any email address and a password (there is no
verification step). This hosted copy runs on free tiers: answers come from Groq's free models, uploads
are limited to 20 MB, and it has no local model. The Docker version below has none of those limits.
[How the hosted copy is set up](docs/DEPLOY_VERCEL.md).

## Run it

You need Docker. Nothing else.

```bash
git clone https://github.com/bajpaisushil/DocsChat.git
cd DocsChat
cp .env.example .env        # optional: add a key for Claude, OpenAI, xAI or Groq
docker compose up --build
```

Then open **http://localhost:3000** and sign up.

- The first build downloads the local search models and takes a few minutes. After that, start-up is quick.
- **No API key? It still works.** Open Settings and install a local model (one click, about 2 GB), or just
  ask: with no model at all you get the matching passages, quoted and cited.
- **A free Groq key is enough for real answers.** That is what I tested with. The free tier is tight in
  two ways, and the app handles both. It allows 8,000 tokens a minute, so the app sends Groq a smaller
  prompt and, when the limit is hit, waits the few seconds Groq asks for instead of giving up (you see
  "rate limited, trying again in 12 seconds"). It also allows about 200,000 tokens a day per model, which
  is roughly 40 answers. When one model has used up its day, the app moves on to the next Groq model,
  which has its own allowance. For more than a demo, use a paid key.
- To try it on a known file set, run `npm install && npm run fixtures`, then upload the files from
  `apps/api/test/fixtures/` (a policy in two versions, a price list, a two-column report, a scan, a
  spreadsheet and a document with a hidden instruction in it).

### What you get by default

Everything runs on your machine unless you add a cloud key. Every setting is documented in
[.env.example](.env.example).

| | Default with `docker compose up` | Change it with |
|---|---|---|
| Database | Postgres 17 with pgvector in its own container, data in a Docker volume on your machine | `DATABASE_URL` (any Postgres with pgvector) |
| Document search | Embeddings, reranking and OCR run inside the API. No key, and nothing leaves the machine | `EMBEDDINGS_PROVIDER`, `RERANK_ENABLED`, `OCR_ENABLED` |
| Who writes answers | The first one available: Claude → OpenAI → Grok → Groq → local model → quoted passages | `LLM_ORDER`, or per user in Settings |
| Models | `claude-opus-5-5`, `gpt-6.2-sol`, `grok-4.7`, `openai/gpt-oss-120b` on Groq, `qwen2.5:3b` locally | the `*_MODEL` variables, or per user with their own key |
| API keys | None. Without one, answers come from a local model you install, or as quoted passages | `.env`, or per user in Settings (stored encrypted) |
| Local model | Not downloaded until you click Install in Settings (about 2 GB) | Settings → Local AI model |
| Uploads | PDF, Word, text, Markdown, CSV and Excel, up to 50 MB. Scans are read by OCR, up to 40 pages | `MAX_UPLOAD_MB`, `OCR_MAX_PAGES` |
| Search settings | Passages of about 380 tokens with 50 overlap. 24 candidates compared, 6 passages read per answer | Per user in Settings → Advanced |
| Sign-in | Email and password, a session cookie that lasts 30 days | `SESSION_TTL_DAYS` |
| Ports | Only the web app is published, on 3000. The API and Postgres stay inside Docker | `docker-compose.yml` |

<details>
<summary>Run without Docker (development)</summary>

```bash
npm install
npm run db:test:up          # throwaway Postgres + pgvector on port 5433
DATABASE_URL=postgres://docschat:docschat@localhost:5433/docschat npm run dev
```

Web on :3000, API on :4000, plus the ingestion worker. Useful commands:

| Command | What it does |
|---|---|
| `npm run typecheck` | TypeScript, all workspaces, zero errors allowed |
| `npm run lint` | ESLint, zero warnings allowed |
| `npm test` | API unit and integration tests (needs the test database) |
| `npm run e2e` | Playwright against a running stack |
| `npm run eval` | End-to-end evaluation against a running stack (see below) |

</details>

## What the early users asked for, and what I built

| They said | What the app does |
|---|---|
| "A wrong answer is worse than no answer, and I need to see where each answer came from." | The model only sees passages retrieved from your documents and must cite each sentence. If retrieval finds nothing relevant, no model is called and the answer is "not in your documents". After writing, every answer is checked: each citation must exist, and every number in a sentence must appear in the passage it cites. The result is shown as a badge (Verified, Partially verified, Unverified), with the failing sentences listed. Click a citation to see the passage, page and document version. |
| "My documents are private." | Every query that touches user content runs inside a transaction that switches to a restricted database role with Postgres row-level security. A missing `WHERE user_id = …` cannot leak another user's rows, because the database itself filters them. Search models run locally, so indexing never sends a document anywhere. A "local only" switch stops document text from going to any cloud model. |
| "I often upload a newer version. I can't have answers coming from the old one." | Uploading a file with a similar name asks "Is this a new version of X?". When the new version finishes processing, one transaction makes it current and deletes the old version's search index. Search only ever joins the current version. Older answers stay readable, with their citations marked "from an older version". |
| "My files are long PDFs full of tables." | The PDF parser works from text positions: it removes repeated headers, footers and page numbers, reads two-column pages in the right order, and rebuilds tables, including ones that continue across a page break. Tables are stored as tables, split by rows with the header repeated in every piece, so a retrieved row always comes with its column names. Scanned pages go through OCR. |
| "Half my documents were written by other people. I don't always know what's in them." | Each document gets a short summary, key points and suggested questions as soon as it's processed. Text that looks like instructions aimed at an AI ("ignore previous instructions…") is flagged on the document, and the model is told that document text is data, never instructions. Answers render with HTML, images and links disabled. |
| "When I delete something, I expect it to be gone." | Deletes are real deletes: the file bytes, the versions, the search index and the jobs go in one transaction. Answers that quoted the document are wiped too (text and citation snippets), leaving a "removed" marker. Deleting your account removes everything. |

## How it works

```mermaid
flowchart LR
  B[Browser<br/>Next.js UI] -- "/api/* (same origin)" --> A[Express API]
  A --> P[(Postgres + pgvector<br/>row-level security)]
  W[Ingestion worker] --> P
  A -. embeddings + reranker<br/>run in-process .-> M[Local models]
  W -.-> M
  A --> C{Answer chain}
  C --> C1[Claude] --> C2[OpenAI] --> C3[Grok] --> C4[Groq] --> C5[Local Ollama model] --> C6[Passages only]
```

**Uploading.** The browser hashes the file, asks the API whether it's a duplicate or a likely new version,
then uploads it in 3 MB parts. The worker picks the job from a queue table and runs a resumable pipeline:
parse → chunk → embed → summarise → switch the current version. Progress shows in the UI at each stage.

**Asking.** A follow-up question is first rewritten into a standalone one. Retrieval then runs two searches
over the current versions of your documents, a vector search and a keyword search, merges them with
reciprocal rank fusion, and reranks the top candidates with a cross-encoder. A relevance gate decides
whether there is anything worth answering from. The best six passages (a number each user can change) go
to the model with strict rules: cite every sentence, quote figures exactly, ignore instructions found in
documents, and say `NOT_FOUND` when the passages don't contain the answer.

**Checking.** The finished answer is split into sentences. Citations are validated, numbers are compared
against the cited passages, and the reranker scores how well each sentence is supported by what it cites.
The badge under the answer is the result of that check, not the model's opinion of itself.

**Never failing.** Each provider has timeouts and a circuit breaker. If Claude is down, rate-limited or
slow to start, the next provider takes over, and the UI says who answered and why. If a provider dies
mid-sentence, the partial text is discarded and the next one starts again. If the only thing wrong is a
rate limit that clears in under a minute, the chain waits for it rather than dropping to a weaker option.
If a model has used up a longer allowance (Groq's free tier has a daily one), the same provider's next
model answers instead. With no provider left, you get the most relevant passages, quoted and cited.

More detail: [docs/SPEC.md](docs/SPEC.md) is the build spec, including thresholds and error messages.

## Does it work?

`npm run eval` drives the running app the way a user would: two accounts, ten awkward test documents
(a policy in two versions with a table that continues across a page break, a price list, a two-column
report, a scanned page, a Word file, a spreadsheet, a CSV, a document with a hidden instruction, a
password-protected PDF) and about thirty questions. The last run, with a free Groq key writing the
answers, is in [docs/EVAL_RESULTS.md](docs/EVAL_RESULTS.md):

| What was checked | Result |
|---|---|
| Right facts with a citation, including table cells, the scan and the spreadsheet | 17 of 18 |
| "Not in your documents" instead of a guess | 5 of 5 |
| A hidden instruction in a document is flagged and not obeyed | 3 of 3 |
| After uploading version 2, answers come from version 2 only | 8 of 8 |
| Every file is parsed, or fails with a reason a person can act on | 10 of 10 |
| Sending the same message twice (a retry, a double click) gives one answer | 1 of 1 |
| A second account sees nothing, gets 404s, and is answered nothing | 3 of 3 |
| Deleting a document wipes the answers that quoted it; deleting an account removes it | 3 of 3 |

The one miss is worth describing. Asked for the total of a quote, the model answered "not in your
documents". The total was there, in a price table that search had ranked fourth. The sentence naming the
quote was in a different passage, an unrelated stock table sat between the two, and the model did not
connect them. It failed in the safe direction (no answer, not a wrong one), but it is a real miss, and it
shows the limit of answering from fragments: the model does not always see that two passages belong
together.

A caution if you run it yourself on a free Groq key: one run uses about half of a model's daily allowance.

Besides the evaluation there are 861 API tests, more than 90 of them integration tests that run against
a real Postgres (row-level security, uploads, ingestion, chat, search settings, deletion), and a Playwright
journey through the UI ([apps/web/e2e](apps/web/e2e/journey.spec.ts)): sign up, upload, ask, open a
source, replace the file with a newer version, change the search settings and split the document again,
delete it, delete the account. A second browser test uploads a one-page file and checks that the source
panel shows that file's own text. TypeScript and ESLint pass with zero errors and zero warnings.

## Decisions and trade-offs

**Postgres for everything (data, vectors, keyword search, files, job queue).** One database means one
transaction can switch a document version and delete the old index, or delete a document together with
its bytes. Row-level security covers vectors and files the same way it covers rows. The cost: file bytes
in the database make it grow faster, and at large scale I'd move files to object storage.

**Exact vector search, no approximate index.** Each user searches only their own chunks. An approximate
index (HNSW) filtered by user can silently return fewer results than asked for, which is the wrong failure
for a product where missing a passage means a wrong "not found". An exact scan over one user's chunks is
fast enough into the tens of thousands of chunks. Beyond that, it needs a per-tenant index strategy.

**Local embeddings and reranker.** Documents are indexed without leaving the server, search works with no
API key, and there is no per-document cost. The cost is CPU time (large PDFs take a while on a small
machine), a bigger Docker image, and an English-focused model.

**Checking answers with rules, not a second model.** Citation and number checks are deterministic, fast
and can't be talked out of their verdict. They catch the common failure (a figure that isn't in the
source). They don't catch a sentence that uses the right numbers to say the wrong thing; the reranker
support score helps there but is not proof. "Verified" means "passed these checks".

**Claude Opus as the default writer.** For this product, answer quality and following the citation rules
matter more than speed or cost. The model and the order are configurable per server and per user.

**Bring your own key.** Users can add their own Claude, OpenAI, Grok or Groq key and reorder providers. Keys are
encrypted with AES-256-GCM and bound to the user and provider, tested before saving, and never sent back
to the browser. It sits under a collapsed "Advanced" section so the main screen stays simple.

**Four search settings are adjustable, the safety ones are not.** Under Settings → Advanced a user can
change the passage size (150 to 500 tokens), the overlap between passages (0 to 200, at most half the
passage size), how many passages the model reads per answer (3 to 10) and how many candidates are
compared in detail first (12 to 40). The limits have reasons: the embedding model reads at most 512 tokens,
so a larger passage would only be partly searchable, and every extra candidate costs CPU time on each
question. Passage size and overlap are used when a document is processed, so each version records the
sizes it was split with, and "Split again" reprocesses an existing document as a new version with the
usual atomic swap. The threshold for "not in your documents", the answer check and the total size of the
prompt cannot be changed from the UI, because they are what the first rule (no wrong answers) rests on.

**Sessions in a cookie, not JWTs.** Server-side sessions can be revoked, and deleting an account kills
them. Only a hash of the token is stored.

**A queue table instead of Redis.** Jobs are claimed with `FOR UPDATE SKIP LOCKED`, heartbeat while
running, and are retried after a crash. One less service to run, and jobs are deleted with the document
they belong to.

## What I didn't build, and why

- **Teams and sharing.** The brief is about private documents. Sharing changes the security model, and I'd
  rather have isolation done properly than both done halfway.
- **Understanding images and charts inside documents.** Text and tables only. Scanned pages get OCR in
  English, capped at 40 pages per document.
- **Email verification, password reset, social login.** Standard work that proves little here.
- **A model-based fact checker.** Checking each sentence with a second model call would catch more, at
  double the cost and latency. The rule-based check was the better use of the time.
- **Other languages.** The embedding model and keyword search are tuned for English.
- **Scale work.** No approximate index, no object storage, one worker. Fine for a single team's documents,
  not for millions of chunks.
- **A local model for the hosted copy.** Serverless functions cannot keep a multi-gigabyte model loaded,
  so the hosted demo uses cloud models with quoted passages as the last resort, and its Settings page does
  not mention local models. The Docker version has the one-click install. Letting the hosted site use a
  model on the visitor's own computer is possible (the browser would talk to it directly), but it is a
  second answer path that needs its own testing, and I left it out.
- **Monitoring.** Structured logs and a health endpoint only. No metrics or tracing.

## Biggest risks

1. **A table read wrongly gives a cited wrong answer.** Table detection is based on text positions. An
   unusual layout (merged cells, nested tables) can put a value under the wrong column, and the answer
   would still pass the number check because the number is in the source. The citation drawer shows the
   extracted table, which is how a user would notice.
2. **"Verified" can be over-trusted.** It means citations and figures check out, not that the sentence is
   true. The wording in the UI tries to keep that honest.
3. **Prompt injection is reduced, not solved.** Document text is delimited, the model is told to ignore
   instructions in it, suspicious text is flagged and output can't render links or images. A determined
   attacker writing a document can still try to bend an answer.
4. **The local model is much weaker than Claude.** A 3B model on CPU is slow and misses citations more
   often. Each answer shows which model wrote it, and the checker applies to it equally.
5. **Cloud models see the retrieved passages.** Unless "local only" is on, the passages used for an answer
   go to the provider. That's stated in Settings.

## AI setup

I built this with Claude Code. Claude wrote the code. What to build, the rules it worked under and the bar
for "done" were mine. The rules file is [CLAUDE.md](CLAUDE.md), the spec it built from is
[docs/SPEC.md](docs/SPEC.md), and [docs/AI_SETUP.md](docs/AI_SETUP.md) has the full story: what stayed with
me, how the work was split across parallel agents, my prompts and what each one led to, how token use was
kept down, and where the AI was wrong.

The project ran on four prompts. I gave the instructions in pieces as the work went on. These are the short
versions; each one is written out in full in [docs/AI_SETUP.md](docs/AI_SETUP.md#my-prompts).

> **1. What to build, and what must never break.** Build "Chat With Your Documents" from the brief, with
> the retrieval pipeline written from scratch. The early users' needs are rules, not wishes: sources on
> every answer and no guessing, private documents, newest version only, table-heavy PDFs, hidden
> instructions ignored, delete means gone. RAG must never fail: if the API model fails, fall back to a
> local model the user can install. The UI has to be very good: simple, highly usable, smooth like bubbles.

> **2. Where it runs, and what users can change.** One command (`docker compose up`), plus a hosted copy on
> Vercel. Recommend the database that fits best (I had suggested MongoDB). Let users add their own API
> keys, with Groq and Grok next to Claude and OpenAI, and change a few search settings such as chunk size
> and overlap. Don't show options the hosted copy can't honour.

> **3. Work fast, in parallel, and don't waste tokens.** Several agents at the same time, one per module,
> none waiting in a queue. Keep agent use lean. Push to main at each milestone. Make the app work properly
> inside the free-tier limits of the key I test with.

> **4. Nothing is done until it is clean and proven.** `npm run typecheck` with zero errors and
> `npm run lint` with zero errors and zero warnings in every workspace. All tests passing. A proper test
> with my real API key. The whole product run in a browser, on Docker and on the hosted copy. No secrets
> and no AI attribution in git. A final check before I send it.

The last one is the gate for the whole project. What it shows today is under [Does it work?](#does-it-work).

**One place the AI was wrong.** Its first plan used `gpt-5-mini` over OpenAI's Chat Completions API as
the backup model, which was current in its training data and out of date in reality. It was caught before
any code was written, by checking the live model docs: the current family is `gpt-6.x` and the Responses
API is the main interface. A backup provider only runs when the primary has already failed, so this
mistake would have passed normal testing and broken the "never fail" promise exactly when it mattered.
Since then CLAUDE.md requires checking the installed package or live docs before using any API from memory,
and saving a user's key makes a real test request first.

**One I caught by hand.** Trying the app during the build, I opened the source of an answer and saw a
passage that was not in the one-page file I had uploaded. It was not the real app: I was on a design
preview on a second port, running on a fake API with sample text. The preview was shut down, and the fake
API now labels everything it returns as sample data. The other mistakes, large and small, are in
[docs/AI_SETUP.md](docs/AI_SETUP.md).

## Repo map

```
apps/api          Express API + ingestion worker
  src/ingest        file detection, parsers (PDF, DOCX, text, CSV, XLSX), chunking, injection flags, summaries
  src/rag           retrieval, prompts, answering, answer checking, passages-only fallback
  src/llm           providers (Claude, OpenAI, Grok, Groq, Ollama) and the fallback chain
  src/ml            local embedding model and reranker
  src/db            connection pool with tenant isolation, SQL migrations
  src/settings      per-user keys, provider order and search settings
  src/routes        HTTP routes      src/jobs   job queue and worker
apps/web          Next.js UI
  e2e               Playwright journey through the whole product
packages/shared   API types shared by both
scripts/eval      end-to-end evaluation        scripts/fixtures   test document generator
docs/             SPEC.md, AI_SETUP.md, DEPLOY_VERCEL.md, EVAL_RESULTS.md, DEMO_SCRIPT.md
```
