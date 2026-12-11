# The hosted copy on Vercel

The live demo at **https://docschat-web.vercel.app** is this repository deployed to Vercel's free
(Hobby) plan, with a free Neon Postgres database. This page says how it is set up, how it differs from
the Docker version, how to deploy your own copy, and what its limits are.

## How it is set up

```mermaid
flowchart LR
  B[Browser] --> W["docschat-web<br/>Next.js project"]
  W -- "/api/* proxied" --> A["docschat-api<br/>Express, one function, Singapore"]
  A --> N[("Neon Postgres + pgvector<br/>Singapore")]
  A --> G[Groq]
```

- **Two Vercel projects, one repository.** `docschat-web` builds `apps/web` (Next.js). `docschat-api`
  builds `apps/api` (Express) into a single function. The browser only ever talks to the web domain;
  `/api/*` is proxied to the API project, so cookies stay same-origin and there is no CORS setup.
- **Database.** Neon, created through the Vercel Marketplace and connected to the API project. The API
  uses Neon's pooled connection string. The function runs in Singapore (`sin1`), the same region as the
  database, so a health check that goes all the way to the database answers in about 0.4 seconds.
- **Search models.** The embedding model, the reranker and the OCR data are downloaded while the
  function is built and shipped inside it (about 211 MB of Vercel's 250 MB limit). Nothing is fetched
  from a model hub while a request is being served.
- **Answers.** Written by Groq, using the key stored as an encrypted project variable.

## What is different from the Docker version

| | Docker (`docker compose up`) | Hosted copy |
|---|---|---|
| Processing uploads | A worker process that is always running | No worker can exist. The API processes the queue after it has sent its response, for up to 300 seconds at a time, and picks up where it stopped on the next request |
| Local AI model on the server (Ollama) | One-click install in Settings | Not available. A function cannot keep a multi-gigabyte model loaded, so Settings does not offer it |
| Model in the user's browser | Available | Available. It runs on the visitor's device, so the server does not need to hold a model |
| When no AI model on the server can answer | Local model, then quoted passages | Quoted passages. If the user installed the browser model, it may replace them with the sentences that answer the question (quotes only, checked by the server) |
| Upload size | 50 MB | 20 MB (files are stored in the database, and the free database is small) |
| Scanned pages read by OCR | 40 per document | 15 per document, to keep one file inside one 300-second window |
| First request after a quiet spell | Instant | Slower, while the function and the database wake up |
| Clean-up of abandoned uploads and expired sessions | Every ten minutes, by the worker | Not scheduled (see the limits below) |

One consequence of having no worker: processing only moves forward while someone has the app open.
The documents page polls while a file is being processed, and each poll lets the API continue. If you
close the tab mid-upload, the file finishes when you come back.

## Deploy your own copy

You need the Vercel CLI, logged in. Run everything from the repository root.

```bash
# 1. Two projects that build from their own folders but can read the shared files above them
vercel project create docschat-api
vercel project create docschat-web
vercel project update docschat-api --root-directory apps/api --framework express \
  --node-version 24.x --fluid-compute --source-files-outside-root-directory
vercel project update docschat-web --root-directory apps/web --framework nextjs \
  --node-version 24.x --source-files-outside-root-directory

# 2. A database for the API project (accepting Neon's terms is a one-time step per account)
vercel integration add neon --name docschat-db --billing-plan free_v3 \
  --meta region=sin1 --meta auth=false --no-connect --no-env-pull
vercel integration resource connect docschat-db docschat-api --environment production

# 3. Settings for the API project
P=docschat-api
vercel env add DEPLOYMENT          --environment production --value vercel --yes --project $P
vercel env add JOB_RUNNER          --environment production --value inline --yes --project $P
vercel env add COOKIE_SECURE       --environment production --value true   --yes --project $P
vercel env add ALLOW_REMOTE_MODELS --environment production --value false  --yes --project $P
vercel env add OCR_MAX_PAGES       --environment production --value 15     --yes --project $P
vercel env add MAX_UPLOAD_MB       --environment production --value 20     --yes --project $P
vercel env add APP_ORIGIN          --environment production --value https://docschat-web.vercel.app --yes --project $P

# Secrets go in on standard input, marked sensitive, so they never appear in a command line
openssl rand -base64 32 | tr -d '\n' | vercel env add APP_ENCRYPTION_KEY --environment production --sensitive --yes --project $P
printf %s "$GROQ_API_KEY"          | vercel env add GROQ_API_KEY       --environment production --sensitive --yes --project $P

# 4. API first, then the web project, which is built with the API's address
vercel deploy --prod --project docschat-api --yes
vercel env add API_INTERNAL_URL --environment production --value https://docschat-api.vercel.app --yes --project docschat-web
vercel deploy --prod --project docschat-web --yes
```

Use your own project names and domains: `APP_ORIGIN` must be the web project's address and
`API_INTERNAL_URL` the API project's. Any of `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY` or
`GROQ_API_KEY` works for answers; with none, answers are quoted passages.

Three files make this work and are easy to mistake for leftovers:

| File | Why it exists |
|---|---|
| [apps/api/vercel.json](../apps/api/vercel.json) | Install and build commands (including the model download), the 300-second limit, the region, and which files travel with the function |
| [apps/api/index.js](../apps/api/index.js) | The entry point Vercel's Express support looks for. Docker and local runs do not use it |
| [.vercelignore](../.vercelignore) | The CLI does not read `.gitignore`. Without this allowlist it would upload the local `.env` |

## What had to change in the code

Running on a managed database and on functions showed four things a local Postgres had hidden:

- **Switching to the restricted role.** Every request that touches user data runs as a restricted
  database role, which is what enforces row-level security. On Postgres 16 and later, a database owner
  that is not a superuser may create that role and still not be allowed to switch to it. On Neon every
  document and chat request would have failed. Migration `003_grant_set_role.sql` adds the missing grant.
- **The migration lock.** Migrations used a session-level lock, which a connection pooler in transaction
  mode can hand to a different session. They now run in one transaction with a transaction-level lock.
- **Running out of time.** When a function reaches its time limit mid-file, the job is put back in the
  queue. That hand-back did not count as an attempt, so a file too slow to ever finish would have been
  retried forever. It now counts, and after three tries the file fails with a message that says so:
  "This file takes longer to process than this server allows. Try a smaller file, or split it into parts."
- **Starting without a database.** A failed start returned Vercel's HTML error page. It now returns the
  same JSON error shape as everything else, with a 503.

## What was checked on the live site

- `GET /api/health` answers `{"ok":true,"db":true}` directly and through the web domain.
- A request without a session gets 401. A state-changing request from another origin gets 403.
- The Playwright journey in [apps/web/e2e](../apps/web/e2e/journey.spec.ts) passes against the live
  URL: sign up, upload a PDF, read its summary, ask a question and open the cited source, ask something
  the document does not contain, upload a newer version and ask again, delete the document, sign out.

```bash
E2E_BASE_URL=https://docschat-web.vercel.app npm run e2e
```

## Limits and risks of this setup

- **It is a demo-sized deployment.** The free plan allows four hours of CPU time a month. Embedding a
  300-passage document takes about 30 seconds of it. Enough to try the product, not to run it for a team.
- **Groq's free tier.** About 40 answers a day per model before the app moves to the next model, and
  quoted passages after that (or the browser model's answer, for users who installed it). A paid key
  removes this.
- **The browser model depends on one other host.** Its weights (about 0.5 GB) come from the Hugging Face
  hub, once, and are then kept in the browser's cache. If the hub is unreachable, the install fails with a
  message and answers stay as quoted passages. The library and its WebAssembly runtime are served by the
  web app itself: `scripts/copy-browser-llm.mjs` copies them into `public/browser-llm` before every build.
  They first came from a public CDN, and one slow answer from it was enough to fail an install.
- **The database is small.** Uploaded files live in Postgres, and the free database tier has little
  storage. That is the reason for the 20 MB upload limit.
- **No scheduled clean-up.** The Docker worker removes abandoned uploads and expired sessions every ten
  minutes. The hosted copy has no worker and no scheduled job, so those rows stay until someone adds a
  Vercel cron job that calls the same clean-up.
- **Not tested here:** very long answers through the proxy between the two projects (Vercel documents a
  time limit for proxied requests), and how the sign-up rate limit behaves when many visitors share an
  address. Neither came up in testing, but neither was pushed.
