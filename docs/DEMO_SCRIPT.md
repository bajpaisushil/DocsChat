# Demo video script

Five to six minutes. Each step shows one thing the early users asked for. The test files come from
`apps/api/test/fixtures/` (they are in the repo; `npm run fixtures` regenerates them).

Record on the Docker version. It shows everything, including the background worker and the local model.
The hosted copy (https://docschat-web.vercel.app) runs the same code on free tiers, without a model on
the server, so mention it at the end instead of recording on it.

**Before recording**

- `docker compose up --build`, wait until http://localhost:3000 loads.
- Keep two browser windows ready: a normal one and a private one (for the second account).
- Have the fixtures folder open in a file manager so you can drag files in.
- If you want to show the local model, install it from Settings beforehand (the download takes a few minutes).
- If you want to show the model in the browser, install that from Settings beforehand too ("AI model in
  your browser", about 0.5 GB). Try one question with it before recording: without a graphics chip it
  needs a minute or more per answer and its answers often fail the check, and then it is better to describe
  it than to wait for it on camera.
- Put at least one API key in `.env` before starting, so answers are written by a model. With a free Groq
  key, leave a few seconds between questions: the free tier allows 8,000 tokens a minute, and when it is
  used up the app shows "rate limited, trying again in N seconds" and then answers.
- A free Groq key also has a daily allowance of roughly 40 answers per model. This script asks about
  eight questions, so a fresh day is plenty. Don't run `npm run eval` with the same key on the day you
  record: one run uses about half of a model's day.

## 1. Sign up and upload (40 s)

**Do:** Sign up. On Documents, drag in `policy-v1.pdf`, `pricing-table.pdf`, `handbook.docx`,
`inventory.xlsx`, `scanned.pdf` and `injection.pdf` together.

**Say:** "Anyone can sign up and upload PDFs, Word files, spreadsheets or text. Files are processed in the
background by a worker, and you can see each stage: reading, splitting, indexing, summarising. The search
models run inside the app, so nothing is sent anywhere to be indexed."

## 2. Documents you didn't write (30 s)

**Do:** Open `policy-v1.pdf`. Show the summary, key points and suggested questions. Then open
`injection.pdf` and point at the warning.

**Say:** "Half my users' documents were written by someone else. So every document gets a summary and
questions it can answer. This one contains a line telling an AI to ignore its instructions. The app flags
it, and treats document text as data, never as instructions."

## 3. An answer with proof (50 s)

**Do:** Click a suggested question, or ask: *"How much can I spend per night on a hotel?"* Let it stream.
Click a citation chip to open the source panel. Point at the badge and "Answered by".

**Say:** "The answer comes only from my documents, and every sentence has a citation. This figure lives in
a table that runs across a page break in the PDF. Clicking the citation shows the exact passage, the page
and the document version. After the model finishes, the app checks the answer: every citation must exist,
and every number must appear in the passage it cites. That check is what this Verified badge means."

## 4. No answer beats a wrong answer (25 s)

**Do:** Ask: *"How many stock options do new employees receive?"*

**Say:** "That isn't in any of my documents, so it says so. It doesn't guess. In the clear cases the model
isn't even called, because the search found nothing relevant."

## 5. A newer version replaces the old one (50 s)

**Do:** Drag in `policy-v2.pdf`. Choose "New version" in the dialog. When it's ready, ask the hotel
question again in a new chat. Then go back to the first chat and show the "older version" mark on its
citation.

**Say:** "When I upload a newer file, the app recognises it and asks if it's a new version. The moment it's
processed, the old version's search index is deleted in the same database transaction, so an answer can
never come from the old one. Now it says $250 instead of $200. My earlier answer is still there, clearly
marked as coming from an older version."

## 6. Private by construction (30 s)

**Do:** In the private window, sign up as a second user. Show the empty Documents page. Ask the hotel
question.

**Say:** "A second account sees nothing and gets nothing. This isn't only a filter in my code: the database
enforces it with row-level security, so even a query that forgot its filter returns no rows from another
user."

## 7. Delete means gone (30 s)

**Do:** Back in the first window, delete the policy document (read the confirmation dialog). Open the
earlier chat and show the removed answer. Ask the hotel question again.

**Say:** "Deleting removes the file, every version, and the search index. Answers that quoted it are wiped
too, because they contained its text. And of course it can't answer from it any more."

## 8. It never fails, and it can be tuned (70 s)

**Do:** Open Settings. Show the provider chain, the local model and the "AI model in your browser" card.
Switch on "Local only" (or stop your internet connection) and ask a question. Point at "Answered by".
Then open "Advanced: use your own API keys", and after that "Advanced: search settings" with its four
sliders.

**Say:** "This list is the order the app tries. Claude first when there is a key for it, then OpenAI, Grok
and Groq, then a local model running on this machine that I installed from this screen. Today my answers
come from Groq, because that is the key I added. If a provider is down or slow, the next one takes over.
If nothing at all is available, I still get the matching passages, quoted and cited. Every answer says
which model wrote it. Users can also bring their own API keys, which are stored encrypted.

"There is one more option for people with no key at all: a small model that runs in my own browser. When
the server can only show passages, that model picks out the sentences that answer the question, on my
device. It is only allowed to quote my document, and the server checks every sentence before anything is
saved. If the check fails, I keep the passages. That one also works on the hosted
site, where the server cannot run a model.

"And people who want to tune the search can change four things: how big the passages are, how much they
overlap, how many passages the model reads, and how deep the search goes. Each has limits. The one thing
they can't change is how strict the app is about saying 'not in your documents'. If I change the passage
size, any document I already have can be split again in one click, and answers keep coming from the
current version until the new one is ready."

## 9. Close (25 s)

**Do:** Show https://docschat-web.vercel.app in a tab.

**Say:** "Under the hood it's Next.js, Express and Postgres with pgvector, all TypeScript, and the retrieval
pipeline is written from scratch. One command runs all of it with Docker, and the same code is live on
Vercel at this address. The README covers the trade-offs, what I left out, and the risks I'd work on next.
It also shows how I used AI to build it, including where the AI was wrong."
