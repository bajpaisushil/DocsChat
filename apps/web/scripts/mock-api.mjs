#!/usr/bin/env node
/**
 * DocsChat mock API — for UI development and visual QA without Postgres or AI keys.
 * Implements the HTTP contract in packages/shared/src/index.ts with realistic, in-memory data:
 * documents in every state (with live processing progress), conversations, a streamed chat answer
 * (status → sources → deltas with [n] markers → final with verification), system status, AI
 * settings, search settings (with "split again" for a document) and a streamed local-model
 * download.
 *
 *   node scripts/mock-api.mjs            # listens on :4100 (PORT to override)
 *   API_INTERNAL_URL=http://localhost:4100 npx next dev -p 3100
 *
 * Sessions: cookie `dc_session`. The token "demo" is pre-seeded with rich data; signing up creates
 * an empty account. Handy triggers in questions: "fallback", "error", "weather" (not found),
 * "passages", "slow".
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 4100);
const SPEED = Number(process.env.MOCK_SPEED ?? 1); // >1 = faster streams and processing

/* ------------------------------------------------------------------------------------------ */
/* helpers                                                                                    */
/* ------------------------------------------------------------------------------------------ */

// Everything this server returns is made up. Passages and answers say so, so that a preview
// running on it is never mistaken for the real app reading a real file.
const SAMPLE_ANSWER_NOTE = "_Design preview: a sample answer, not taken from your documents._\n\n";
const sampleNote = (title) => `\n\n_Sample text from the design preview, not from “${title}”._`;

const now = () => new Date().toISOString();
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / SPEED));

function send(res, status, body, headers = {}) {
  if (status === 204) {
    res.writeHead(204, headers);
    res.end();
    return;
  }
  const json = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(json);
}

function fail(res, status, code, message, details) {
  send(res, status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const buf = await readBody(req);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
}

function cookieToken(req) {
  const header = req.headers.cookie ?? "";
  const match = /(?:^|;\s*)dc_session=([^;]+)/.exec(header);
  return match ? decodeURIComponent(match[1]) : null;
}

function sessionCookie(token) {
  return `dc_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`;
}

function openSse(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  let closed = false;
  res.on("close", () => {
    closed = true;
    clearInterval(ping);
  });
  return {
    send: (event) => {
      if (!closed) res.write(`data: ${JSON.stringify(event)}\n\n`);
    },
    end: () => {
      clearInterval(ping);
      if (!closed) res.end();
    },
    get closed() {
      return closed;
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* seed data                                                                                  */
/* ------------------------------------------------------------------------------------------ */

const startedAt = Date.now();

/** Search settings as the API reports them. `step` is a hint for sliders, not a rule. */
const RAG_DEFAULTS = { chunkTokens: 380, chunkOverlapTokens: 50, passagesPerAnswer: 6, searchDepth: 24 };
const RAG_LIMITS = {
  chunkTokens: { min: 150, max: 500, step: 10 },
  chunkOverlapTokens: { min: 0, max: 200, step: 10 },
  passagesPerAnswer: { min: 3, max: 10, step: 1 },
  searchDepth: { min: 12, max: 40, step: 4 },
};
const RAG_LABELS = {
  chunkTokens: "Passage size",
  chunkOverlapTokens: "Overlap",
  passagesPerAnswer: "Passages per answer",
  searchDepth: "Search depth",
};
const RAG_KEYS = Object.keys(RAG_LIMITS);
const MAX_OVERLAP_SHARE = 0.5;

function version(documentId, n, filename, fileKind, sizeBytes, extra = {}) {
  return {
    id: randomUUID(),
    documentId,
    versionNumber: n,
    filename,
    fileKind,
    mimeType:
      {
        pdf: "application/pdf",
        docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        csv: "text/csv",
        md: "text/markdown",
        txt: "text/plain",
      }[fileKind] ?? "application/octet-stream",
    sizeBytes,
    status: "ready",
    stage: null,
    progress: 1,
    error: null,
    pageCount: null,
    chunkCount: null,
    // The sizes a version was split with: known once it is ready, null for everything else.
    chunking:
      (extra.status ?? "ready") === "ready"
        ? { chunkTokens: RAG_DEFAULTS.chunkTokens, chunkOverlapTokens: RAG_DEFAULTS.chunkOverlapTokens }
        : null,
    warnings: [],
    createdAt: ago(10 * DAY),
    processedAt: ago(10 * DAY),
    supersededAt: null,
    ...extra,
  };
}

function makeDoc({ title, createdAt, updatedAt, overview = null, versions }) {
  const id = versions[0]?.documentId ?? randomUUID();
  return { id, title, createdAt, updatedAt, overview, versions, sha256s: [], simulate: null };
}

function seedDemo() {
  const docs = [];

  // 1. Ready, two versions (v1 superseded)
  {
    const id = randomUUID();
    const v1 = version(id, 1, "Employee Handbook 2025.pdf", "pdf", 2_310_000, {
      status: "superseded",
      createdAt: ago(40 * DAY),
      processedAt: ago(40 * DAY),
      supersededAt: ago(6 * DAY),
      pageCount: 44,
      chunkCount: 160,
    });
    const v2 = version(id, 2, "Employee Handbook 2026.pdf", "pdf", 2_480_000, {
      createdAt: ago(6 * DAY),
      processedAt: ago(6 * DAY),
      pageCount: 48,
      chunkCount: 182,
      warnings: [{ code: "tables_detected", message: "3 tables were found and kept intact." }],
    });
    docs.push(
      makeDoc({
        title: "Employee Handbook 2026",
        createdAt: ago(40 * DAY),
        updatedAt: ago(6 * DAY),
        overview: {
          summary:
            "The company's guide for employees: working hours, paid time off, benefits, remote work and conduct. It explains how vacation grows with years of service and what to do when you're sick.",
          docType: "Policy",
          keyPoints: [
            "New employees get 20 days of paid vacation, rising to 25 after three years.",
            "Remote work is allowed up to three days a week with manager approval.",
            "Sick leave needs a doctor's note after three consecutive days.",
            "Health insurance starts on the first day of the month after joining.",
          ],
          suggestedQuestions: [
            "How many vacation days do new employees get?",
            "What is the remote work policy?",
            "When does health insurance start?",
            "How do I report a sick day?",
          ],
          generatedBy: "Claude Opus 5.5",
        },
        versions: [v2, v1],
      }),
    );
  }

  // 2. Ready spreadsheet
  {
    const id = randomUUID();
    docs.push(
      makeDoc({
        title: "Q3 Sales Report",
        createdAt: ago(3 * DAY),
        updatedAt: ago(3 * DAY),
        overview: {
          summary:
            "Quarterly sales by region and product line for July to September, with targets, actuals and growth compared with Q2.",
          docType: "Spreadsheet",
          keyPoints: ["Total revenue was $4.82M, up 12% on Q2.", "EMEA grew fastest at 18%.", "Hardware missed its target by 4%."],
          suggestedQuestions: [
            "Which region grew the fastest in Q3?",
            "What was total revenue in Q3?",
            "Which product line missed its target?",
          ],
          generatedBy: "OpenAI gpt-6.2-sol",
        },
        versions: [
          version(id, 1, "q3-sales-report.xlsx", "xlsx", 386_000, {
            createdAt: ago(3 * DAY),
            processedAt: ago(3 * DAY),
            pageCount: null,
            chunkCount: 24,
            warnings: [{ code: "tables_detected", message: "4 sheets were read as tables." }],
          }),
        ],
      }),
    );
  }

  // 3. Processing (embedding, live progress)
  {
    const id = randomUUID();
    const doc = makeDoc({
      title: "Master Services Agreement – Acme Corp",
      createdAt: ago(4 * MIN),
      updatedAt: ago(4 * MIN),
      versions: [
        version(id, 1, "MSA Acme Corp signed.docx", "docx", 912_000, {
          status: "processing",
          stage: "embedding",
          progress: 0.58,
          processedAt: null,
          createdAt: ago(4 * MIN),
        }),
      ],
    });
    doc.simulate = { start: Date.now() - 50_000, duration: 150_000, from: 0.4 };
    docs.push(doc);
  }

  // 4. Ready v1 + v2 processing (parsing)
  {
    const id = randomUUID();
    const v1 = version(id, 1, "Office Lease 2024.pdf", "pdf", 1_204_000, {
      createdAt: ago(20 * DAY),
      processedAt: ago(20 * DAY),
      pageCount: 22,
      chunkCount: 64,
    });
    const v2 = version(id, 2, "Office Lease 2024 (amended).pdf", "pdf", 1_310_000, {
      status: "processing",
      stage: "parsing",
      progress: 0.18,
      processedAt: null,
      createdAt: ago(1 * MIN),
    });
    const doc = makeDoc({
      title: "Office Lease 2024",
      createdAt: ago(20 * DAY),
      updatedAt: ago(1 * MIN),
      overview: {
        summary:
          "Lease for the 4th-floor office at 120 Harbour Street: five-year term, rent schedule, service charges and the conditions for ending the lease early.",
        docType: "Contract",
        keyPoints: ["Term of five years from 1 March 2024.", "Either party may end it with 90 days' written notice after year two."],
        suggestedQuestions: ["What is the notice period to end the lease?", "How much is the monthly rent?"],
        generatedBy: "Claude Opus 5.5",
      },
      versions: [v2, v1],
    });
    doc.simulate = { start: Date.now() - 20_000, duration: 240_000, from: 0.05 };
    docs.push(doc);
  }

  // 5. Failed
  {
    const id = randomUUID();
    docs.push(
      makeDoc({
        title: "Scanned invoice March",
        createdAt: ago(2 * HOUR),
        updatedAt: ago(2 * HOUR),
        versions: [
          version(id, 1, "scan_0042.pdf", "pdf", 4_800_000, {
            status: "failed",
            stage: "ocr",
            progress: 0.22,
            processedAt: null,
            createdAt: ago(2 * HOUR),
            error: "We couldn't find any text in this document. If it's a scan, OCR could not read it.",
          }),
        ],
      }),
    );
  }

  // 6. Queued
  {
    const id = randomUUID();
    docs.push(
      makeDoc({
        title: "Team meeting notes",
        createdAt: ago(20 * 1000),
        updatedAt: ago(20 * 1000),
        versions: [
          version(id, 1, "team-meeting-notes.md", "md", 18_400, {
            status: "queued",
            stage: "queued",
            progress: 0,
            processedAt: null,
            createdAt: ago(20 * 1000),
          }),
        ],
      }),
    );
  }

  // 7. Ready with attention warnings
  {
    const id = randomUUID();
    docs.push(
      makeDoc({
        title: "Information Security Policy",
        createdAt: ago(12 * DAY),
        updatedAt: ago(12 * DAY),
        overview: {
          summary:
            "Rules for protecting company information: passwords, device encryption, access reviews and how to report a security incident within 24 hours.",
          docType: "Policy",
          keyPoints: ["Passwords need at least 14 characters.", "Incidents must be reported within 24 hours."],
          suggestedQuestions: ["How quickly must a security incident be reported?", "What are the password rules?"],
          generatedBy: "extractive",
        },
        versions: [
          version(id, 1, "infosec-policy-v3.pdf", "pdf", 3_100_000, {
            createdAt: ago(12 * DAY),
            processedAt: ago(12 * DAY),
            pageCount: 31,
            chunkCount: 97,
            warnings: [
              { code: "scanned_pages_ocr", message: "2 scanned pages were read with OCR and may contain small errors.", pages: [2, 3] },
              {
                code: "possible_prompt_injection",
                message: "Some text looks like instructions aimed at an AI. It's treated as plain text, never followed.",
                pages: [7],
              },
            ],
          }),
        ],
      }),
    );
  }

  const byTitle = Object.fromEntries(docs.map((d) => [d.title, d]));
  const handbook = byTitle["Employee Handbook 2026"];
  const sales = byTitle["Q3 Sales Report"];
  const lease = byTitle["Office Lease 2024"];
  const security = byTitle["Information Security Policy"];

  const cite = (doc, marker, overrides) => {
    const v = overrides?.version ?? doc.versions.find((x) => x.status === "ready") ?? doc.versions[0];
    return {
      marker,
      documentId: doc.id,
      versionId: v.id,
      documentTitle: doc.title,
      versionNumber: v.versionNumber,
      isCurrentVersion: true,
      pageStart: 12,
      pageEnd: 12,
      sectionPath: "4. Time off > 4.1 Vacation",
      snippet: "",
      kind: "text",
      score: 0.82,
      ...overrides,
      ...(overrides?.version ? { version: undefined } : {}),
    };
  };

  const handbookVacation = cite(handbook, 1, {
    snippet:
      "**4.1 Vacation.** Full-time employees receive **20 working days** of paid vacation per calendar year. In the first year the entitlement is prorated from the start date. Unused days (up to 5) may be carried over to the next year with manager approval.",
  });
  const handbookLongService = cite(handbook, 2, {
    pageStart: 13,
    pageEnd: 13,
    sectionPath: "4. Time off > 4.2 Long service",
    snippet:
      "After **three full years** of service the annual vacation entitlement increases to **25 working days**. Long-service days are added on the first day of the following month.\n\n| Years of service | Vacation days |\n|---|---|\n| 0–3 | 20 |\n| 3–5 | 25 |\n| 5+ | 27 |",
    kind: "table",
  });
  const handbookRemote = cite(handbook, 1, {
    pageStart: 18,
    pageEnd: 19,
    sectionPath: "6. Remote work",
    snippet:
      "Employees may work remotely **up to three days per week**, subject to manager approval. Core hours are 10:00–16:00 in the employee's local time. Equipment for home offices is provided on request.",
  });
  const salesTable = cite(sales, 1, {
    pageStart: null,
    pageEnd: null,
    sectionPath: "Sheet: By region",
    kind: "table",
    snippet:
      "Table: By region (rows 1–4 of 4)\n\n| Region | Q2 revenue | Q3 revenue | Growth |\n|---|---|---|---|\n| North America | $2.10M | $2.28M | 8.6% |\n| EMEA | $1.21M | $1.43M | 18.2% |\n| APAC | $0.98M | $1.11M | 13.3% |",
  });
  const leaseV1 = lease.versions.find((v) => v.versionNumber === 1);
  const leaseNotice = cite(lease, 1, {
    version: leaseV1,
    isCurrentVersion: false,
    pageStart: 9,
    pageEnd: 9,
    sectionPath: "12. Termination > 12.3 Break clause",
    snippet:
      "After the second anniversary of the Term Commencement Date, either party may terminate this Lease by giving the other not less than **ninety (90) days' written notice**.",
  });
  const securityIncident = cite(security, 1, {
    pageStart: 7,
    pageEnd: 7,
    sectionPath: "5. Incidents",
    snippet:
      "All suspected security incidents must be reported to the security team **within 24 hours** of discovery, using the incident form or the #security channel.",
  });

  const msg = (role, content, extra = {}) => ({
    id: randomUUID(),
    conversationId: "",
    role,
    content,
    status: "complete",
    createdAt: now(),
    answerStatus: null,
    provider: null,
    model: null,
    fallbackReason: null,
    citations: [],
    verification: null,
    ...extra,
  });

  const conversations = [
    {
      id: randomUUID(),
      title: "Vacation days for new employees",
      documentIds: null,
      createdAt: ago(35 * MIN),
      updatedAt: ago(20 * MIN),
      messages: [
        msg("user", "How many vacation days do new employees get?", { createdAt: ago(35 * MIN) }),
        msg(
          "assistant",
          "New employees get **20 working days** of paid vacation per year [1]. In the first year it's prorated from your start date [1].\n\nAfter **three full years** of service this goes up to **25 days** [2], and to 27 days after five years [2].",
          {
            createdAt: ago(35 * MIN),
            answerStatus: "verified",
            provider: "anthropic",
            model: "Claude Opus 5.5",
            citations: [handbookVacation, handbookLongService],
            verification: { status: "verified", checkedSentences: 3, flagged: [], notes: [] },
          },
        ),
        msg("user", "And can I carry unused days over? How many days can I work from home?", { createdAt: ago(21 * MIN) }),
        msg(
          "assistant",
          "Yes. You can carry over **up to 5 unused days** to the next year, with your manager's approval [1].\n\nFor remote work:\n\n- You can work from home **up to three days per week** [2]\n- Core hours are **10:00–16:00** in your local time [2]\n- Unused remote days can be swapped between weeks.",
          {
            createdAt: ago(20 * MIN),
            answerStatus: "partial",
            provider: "openai",
            model: "OpenAI gpt-6.2-sol",
            fallbackReason: "Claude Opus 5.5 was rate-limited, so OpenAI gpt-6.2-sol answered.",
            citations: [handbookVacation, { ...handbookRemote, marker: 2 }],
            verification: {
              status: "partial",
              checkedSentences: 4,
              flagged: [
                {
                  text: "Unused remote days can be swapped between weeks.",
                  markers: [],
                  flags: ["uncited"],
                  detail: "This sentence has no source, and the handbook doesn't mention swapping remote days.",
                },
              ],
              notes: [],
            },
          },
        ),
      ],
    },
    {
      id: randomUUID(),
      title: "Notice period to end the lease",
      documentIds: [lease.id],
      createdAt: ago(26 * HOUR),
      updatedAt: ago(26 * HOUR),
      messages: [
        msg("user", "What notice do we need to give to end the office lease early?", { createdAt: ago(26 * HOUR) }),
        msg(
          "assistant",
          "After the second anniversary of the lease start, either side can end the lease by giving **at least 90 days' written notice** [1].",
          {
            createdAt: ago(26 * HOUR),
            answerStatus: "verified",
            provider: "anthropic",
            model: "Claude Opus 5.5",
            citations: [leaseNotice],
            verification: { status: "verified", checkedSentences: 1, flagged: [], notes: [] },
          },
        ),
      ],
    },
    {
      id: randomUUID(),
      title: "Q3 revenue by region",
      documentIds: [sales.id],
      createdAt: ago(3 * DAY),
      updatedAt: ago(3 * DAY),
      messages: [
        msg("user", "Which region grew the fastest in Q3?", { createdAt: ago(3 * DAY) }),
        msg(
          "assistant",
          "**EMEA** grew the fastest, up **18.2%** from Q2 to Q3 [1].\n\n| Region | Q3 revenue | Growth |\n|---|---|---|\n| EMEA | $1.43M | 18.2% [1] |\n| APAC | $1.11M | 13.3% [1] |\n| North America | $2.28M | 8.6% [1] |",
          {
            createdAt: ago(3 * DAY),
            answerStatus: "verified",
            provider: "anthropic",
            model: "Claude Opus 5.5",
            citations: [salesTable],
            verification: { status: "verified", checkedSentences: 4, flagged: [], notes: [] },
          },
        ),
        msg("user", "What will revenue be next quarter?", { createdAt: ago(3 * DAY) }),
        msg(
          "assistant",
          "Your documents don't include a forecast for next quarter, so I can't tell you that without guessing. The Q3 report only covers results up to September.",
          { createdAt: ago(3 * DAY), answerStatus: "not_found", provider: "anthropic", model: "Claude Opus 5.5" },
        ),
      ],
    },
    {
      id: randomUUID(),
      title: "Security incident reporting",
      documentIds: null,
      createdAt: ago(9 * DAY),
      updatedAt: ago(9 * DAY),
      messages: [
        msg("user", "How fast do we need to report a security incident?", { createdAt: ago(9 * DAY) }),
        msg(
          "assistant",
          "**I couldn't reach an AI model just now, so here are the most relevant passages from your documents:**\n\n> All suspected security incidents must be reported to the security team within 24 hours of discovery, using the incident form or the #security channel. [1]",
          {
            createdAt: ago(9 * DAY),
            answerStatus: "passages_only",
            provider: "extractive",
            model: "Passages only",
            fallbackReason: "No AI model was reachable (Claude, OpenAI and the local model were all unavailable).",
            citations: [securityIncident],
            verification: { status: "passages_only", checkedSentences: 0, flagged: [], notes: [] },
          },
        ),
        msg("user", "What did the old travel policy say about per diems?", { createdAt: ago(9 * DAY) }),
        msg("assistant", "", { createdAt: ago(9 * DAY), status: "redacted" }),
      ],
    },
    {
      id: randomUUID(),
      title: "Password rules",
      documentIds: [security.id],
      createdAt: ago(45 * DAY),
      updatedAt: ago(45 * DAY),
      messages: [],
    },
  ];
  for (const c of conversations) for (const m of c.messages) m.conversationId = c.id;

  return {
    user: { id: randomUUID(), email: "alex@example.com", name: "Alex Morgan", privacyMode: "standard", createdAt: ago(60 * DAY) },
    password: "password123",
    documents: docs,
    conversations,
    uploads: new Map(),
    settings: defaultSettings({ openaiKey: true }),
    ragSettings: null,
    localModel: { activeModel: "qwen2.5:3b", installed: ["qwen2.5:3b"] },
  };
}

function defaultSettings({ openaiKey }) {
  return {
    byokEnabled: true,
    order: ["anthropic", "openai", "xai", "groq", "ollama"],
    providers: [
      {
        provider: "anthropic",
        label: "Anthropic (Claude)",
        hasUserKey: false,
        last4: null,
        model: null,
        defaultModel: "claude-opus-5-5",
        suggestedModels: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
        serverKeyAvailable: true,
        updatedAt: null,
      },
      {
        provider: "openai",
        label: "OpenAI",
        hasUserKey: openaiKey,
        last4: openaiKey ? "…a1B2" : null,
        model: openaiKey ? "gpt-6.2-astra" : null,
        defaultModel: "gpt-6.2-sol",
        suggestedModels: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-luna"],
        serverKeyAvailable: false,
        updatedAt: openaiKey ? ago(5 * DAY) : null,
      },
      {
        provider: "xai",
        label: "xAI (Grok)",
        hasUserKey: false,
        last4: null,
        model: null,
        defaultModel: "grok-4.7",
        suggestedModels: ["grok-4.7", "grok-4.3", "grok-4.20-0309-reasoning"],
        serverKeyAvailable: false,
        updatedAt: null,
      },
      {
        provider: "groq",
        label: "Groq",
        hasUserKey: false,
        last4: null,
        model: null,
        defaultModel: "openai/gpt-oss-120b",
        suggestedModels: ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"],
        serverKeyAvailable: false,
        updatedAt: null,
      },
    ],
  };
}

function emptyAccount(user, password) {
  return {
    user,
    password,
    documents: [],
    conversations: [],
    uploads: new Map(),
    settings: defaultSettings({ openaiKey: false }),
    ragSettings: null,
    localModel: { activeModel: "qwen2.5:3b", installed: [] },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* search settings                                                                            */
/* ------------------------------------------------------------------------------------------ */

/** `account.ragSettings` is null while the defaults are in use. */
const ragValues = (account) => account.ragSettings ?? RAG_DEFAULTS;

function ragSettingsDTO(account) {
  return {
    values: { ...ragValues(account) },
    defaults: { ...RAG_DEFAULTS },
    limits: RAG_LIMITS,
    maxOverlapShare: MAX_OVERLAP_SHARE,
    customized: account.ragSettings !== null,
  };
}

/** The first thing wrong with a PUT body as `{ field, message }`, or null when it is valid. */
function ragSettingsProblem(body) {
  for (const field of RAG_KEYS) {
    const { min, max } = RAG_LIMITS[field];
    const label = RAG_LABELS[field];
    const value = body?.[field];
    if (typeof value !== "number" || Number.isNaN(value)) return { field, message: `${label} must be a number` };
    if (!Number.isInteger(value)) return { field, message: `${label} must be a whole number` };
    if (value < min) return { field, message: `${label} must be at least ${min}` };
    if (value > max) return { field, message: `${label} can be at most ${max}` };
  }
  const most = Math.floor(body.chunkTokens * MAX_OVERLAP_SHARE);
  if (body.chunkOverlapTokens > most) {
    return {
      field: "chunkOverlapTokens",
      message: `Overlap can be at most half of the passage size (${most} for a passage size of ${body.chunkTokens})`,
    };
  }
  return null;
}

/** token → account */
const sessions = new Map([["demo", seedDemo()]]);
/** email → token */
const accountsByEmail = new Map([["alex@example.com", "demo"]]);

/* ------------------------------------------------------------------------------------------ */
/* documents                                                                                  */
/* ------------------------------------------------------------------------------------------ */

const STAGES = [
  ["parsing", 0, 0.35],
  ["chunking", 0.35, 0.4],
  ["embedding", 0.4, 0.9],
  ["summarizing", 0.9, 0.97],
  ["finalizing", 0.97, 1],
];

/** Advance simulated processing for one document (called on every read). */
function tick(account, doc) {
  const sim = doc.simulate;
  if (!sim) return;
  const pending = doc.versions.find((v) => v.status === "queued" || v.status === "processing");
  if (!pending) {
    doc.simulate = null;
    return;
  }
  const elapsed = (Date.now() - sim.start) * SPEED;
  if (pending.status === "queued") {
    if (elapsed < (sim.queueMs ?? 0)) return;
    pending.status = "processing";
  }
  const t = Math.min(1, sim.from + ((elapsed - (sim.queueMs ?? 0)) / sim.duration) * (1 - sim.from));
  if (t >= 1) {
    const previous = doc.versions.find((v) => v.status === "ready");
    if (previous) {
      previous.status = "superseded";
      previous.supersededAt = now();
    }
    pending.status = "ready";
    pending.stage = null;
    pending.progress = 1;
    pending.processedAt = now();
    pending.pageCount = pending.pageCount ?? (pending.fileKind === "pdf" ? 6 : null);
    // A version records the search settings it was split with.
    const { chunkTokens, chunkOverlapTokens } = ragValues(account);
    pending.chunking = { chunkTokens, chunkOverlapTokens };
    // Splitting the same file again: smaller passages make more of them.
    const resplit = sim.resplit?.chunkCount
      ? Math.max(1, Math.round((sim.resplit.chunkCount * sim.resplit.chunkTokens) / chunkTokens))
      : null;
    pending.chunkCount = pending.chunkCount ?? resplit ?? 18;
    doc.updatedAt = now();
    doc.overview = doc.overview ?? {
      summary: `A ${pending.fileKind.toUpperCase()} document called “${doc.title}”. It covers notice periods, responsibilities and the rules that apply when the agreement ends.`,
      docType: pending.fileKind === "xlsx" || pending.fileKind === "csv" ? "Spreadsheet" : "Policy",
      keyPoints: ["Either party can end it with 30 days' written notice.", "Refunds are paid within 14 days."],
      suggestedQuestions: [
        `What is the notice period in “${doc.title}”?`,
        "How fast are refunds paid?",
        "Who is responsible for repairs?",
      ],
      generatedBy: "Claude Opus 5.5",
    };
    doc.simulate = null;
    return;
  }
  pending.progress = Math.round(t * 1000) / 1000;
  pending.stage = (STAGES.find(([, a, b]) => t >= a && t < b) ?? STAGES[0])[0];
}

function toDocumentDTO(doc) {
  const current = doc.versions.find((v) => v.status === "ready") ?? null;
  const pending =
    [...doc.versions]
      .sort((a, b) => b.versionNumber - a.versionNumber)
      .find((v) => ["uploading", "queued", "processing", "failed"].includes(v.status) && (!current || v.versionNumber > current.versionNumber)) ??
    null;
  return {
    id: doc.id,
    title: doc.title,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    current,
    pending,
    versionCount: doc.versions.filter((v) => v.status !== "uploading").length,
  };
}

function toDetailDTO(doc) {
  return {
    ...toDocumentDTO(doc),
    overview: doc.versions.some((v) => v.status === "ready") ? doc.overview : null,
    versions: [...doc.versions].filter((v) => v.status !== "uploading").sort((a, b) => b.versionNumber - a.versionNumber),
  };
}

const normalizeName = (s) =>
  s
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, "")
    .replace(/\(.*?\)/g, "")
    .replace(/v\d+|\d+/g, "")
    .replace(/[^a-z]+/g, "");

function redactCitations(account, predicate) {
  for (const conversation of account.conversations) {
    for (const m of conversation.messages) {
      if (m.role === "assistant" && m.citations.some(predicate)) {
        m.content = "";
        m.status = "redacted";
        m.citations = [];
        m.verification = null;
      }
    }
  }
}

/** A minimal valid one-page PDF for "Open original". */
function tinyPdf(title) {
  const text = `${title} (mock file)`.replace(/[()\\]/g, "");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 20 Tf 72 760 Td (${text}) Tj ET`;
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/* ------------------------------------------------------------------------------------------ */
/* chat                                                                                       */
/* ------------------------------------------------------------------------------------------ */

function pickSources(account, conversation, documentIds) {
  const scope = documentIds ?? conversation.documentIds;
  const ready = account.documents.filter(
    (d) => d.versions.some((v) => v.status === "ready") && (!scope || scope.includes(d.id)),
  );
  const sources = [];
  for (const doc of ready.slice(0, 3)) {
    const v = doc.versions.find((x) => x.status === "ready");
    sources.push({
      marker: sources.length + 1,
      documentId: doc.id,
      versionId: v.id,
      documentTitle: doc.title,
      versionNumber: v.versionNumber,
      isCurrentVersion: true,
      pageStart: 3 + sources.length * 4,
      pageEnd: 3 + sources.length * 4,
      sectionPath: doc.overview?.docType === "Spreadsheet" ? "Sheet: Summary" : "2. Key terms > 2.1 Notice",
      snippet:
        doc.overview?.docType === "Spreadsheet"
          ? `| Metric | Q2 | Q3 |\n|---|---|---|\n| Revenue | $4.31M | $4.82M |\n| Growth | — | 12% |${sampleNote(doc.title)}`
          : `Either party may end this agreement by giving **30 days' written notice**. Refunds for prepaid fees are paid within **14 days** of the end date.${sampleNote(doc.title)}`,
      kind: doc.overview?.docType === "Spreadsheet" ? "table" : "text",
      score: 0.9 - sources.length * 0.1,
    });
  }
  return sources;
}

async function streamAnswer(account, conversation, body, res) {
  const content = String(body.content ?? "").trim();
  const clientId = String(body.clientId ?? randomUUID());
  const sse = openSse(res);
  const lower = content.toLowerCase();

  // Idempotent retry: an already-answered clientId replays the result.
  const existing = conversation.messages.find((m) => m.clientId === clientId);
  if (existing) {
    const index = conversation.messages.indexOf(existing);
    const reply = conversation.messages[index + 1];
    sse.send({ type: "user_message", message: strip(existing) });
    if (reply && reply.status !== "streaming") {
      sse.send({ type: "final", message: strip(reply) });
      sse.end();
      return;
    }
  }

  const userMessage = existing ?? {
    id: randomUUID(),
    conversationId: conversation.id,
    role: "user",
    content,
    status: "complete",
    createdAt: now(),
    answerStatus: null,
    provider: null,
    model: null,
    fallbackReason: null,
    citations: [],
    verification: null,
    clientId,
  };
  if (!existing) {
    conversation.messages.push(userMessage);
    if (conversation.messages.length === 1 && (!conversation.title || conversation.title === "New chat")) {
      conversation.title = content.slice(0, 60);
    }
    sse.send({ type: "user_message", message: strip(userMessage) });
  }
  conversation.updatedAt = now();

  const assistant = {
    id: randomUUID(),
    conversationId: conversation.id,
    role: "assistant",
    content: "",
    status: "streaming",
    createdAt: now(),
    answerStatus: null,
    provider: null,
    model: null,
    fallbackReason: null,
    citations: [],
    verification: null,
  };
  conversation.messages.push(assistant);

  const slow = lower.includes("slow") ? 4 : 1;
  const stopped = () => sse.closed;
  const finish = (extra) => {
    Object.assign(assistant, extra);
    conversation.updatedAt = now();
  };

  try {
    sse.send({ type: "status", stage: "understanding" });
    await sleep(450 * slow);
    sse.send({ type: "status", stage: "searching" });
    await sleep(800 * slow);
    if (stopped()) return finish({ status: "stopped" });

    if (lower.includes("error")) {
      conversation.messages.pop();
      sse.send({
        type: "error",
        code: "all_providers_failed",
        message: "No AI model could answer and the search index is unavailable.",
      });
      sse.end();
      return;
    }

    const sources = pickSources(account, conversation, body.documentIds);
    if (sources.length === 0 || lower.includes("weather")) {
      const text =
        sources.length === 0
          ? "You haven't uploaded any documents yet, so there's nothing to search. Upload a document and ask again."
          : "I couldn't find anything about that in your documents.";
      finish({ status: "complete", content: text, answerStatus: "not_found", provider: null, model: null });
      sse.send({ type: "final", message: strip(assistant) });
      sse.end();
      return;
    }

    sse.send({ type: "sources", sources });
    const docCount = new Set(sources.map((s) => s.documentId)).size;
    sse.send({
      type: "status",
      stage: "reading",
      detail: `Reading ${sources.length} ${sources.length === 1 ? "passage" : "passages"} from ${docCount} ${docCount === 1 ? "document" : "documents"}…`,
    });
    await sleep(900 * slow);

    let provider = "anthropic";
    let model = "Claude Opus 5.5";
    let fallbackReason = null;
    sse.send({ type: "status", stage: "generating" });
    sse.send({ type: "provider", provider, model });

    const passages = lower.includes("passages");
    const answer = passages
      ? `${SAMPLE_ANSWER_NOTE}**I couldn't reach an AI model just now, so here are the most relevant passages from your documents:**\n\n> Either party may end this agreement by giving 30 days' written notice. [1]\n\n> Refunds for prepaid fees are paid within 14 days of the end date. [${Math.min(2, sources.length)}]`
      : `${SAMPLE_ANSWER_NOTE}Either party can end the agreement by giving **30 days' written notice** [1]. Any prepaid fees are refunded **within 14 days** of the end date [${Math.min(2, sources.length)}].\n\nA few things to keep in mind:\n\n- The notice has to be **in writing**; an email to the account contact counts [1]\n- The 30 days start on the day the notice is received [1]\n- Refunds cover only fees for the period after the end date [${Math.min(2, sources.length)}]`;

    if (lower.includes("fallback")) {
      const partial = "Either party can end the agreement by giving ";
      for (const word of partial.split(/(?<= )/)) {
        if (stopped()) return finish({ status: "stopped", content: assistant.content });
        sse.send({ type: "delta", text: word });
        assistant.content += word;
        await sleep(60);
      }
      await sleep(600);
      sse.send({ type: "reset", reason: "Claude stopped responding, so we're switching to a backup." });
      assistant.content = "";
      fallbackReason = "Claude Opus 5.5 stopped responding, so OpenAI gpt-6.2-sol answered.";
      sse.send({ type: "fallback", from: "Claude Opus 5.5", to: "OpenAI gpt-6.2-sol", reason: fallbackReason });
      provider = "openai";
      model = "OpenAI gpt-6.2-sol";
      sse.send({ type: "provider", provider, model });
      await sleep(500);
    }

    if (passages) {
      provider = "extractive";
      model = "Passages only";
    }
    const tokens = answer.match(/\S+\s*|\s+/g) ?? [];
    for (const token of tokens) {
      if (stopped()) {
        return finish({ status: "stopped", content: assistant.content, provider, model, citations: sources });
      }
      sse.send({ type: "delta", text: token });
      assistant.content += token;
      await sleep((28 + Math.random() * 40) * slow);
    }

    sse.send({ type: "status", stage: "verifying" });
    await sleep(700 * slow);
    if (stopped()) return finish({ status: "stopped", provider, model, citations: sources });

    const cited = sources.slice(0, Math.min(2, sources.length));
    const partialCheck = !passages && sources.length > 1;
    finish({
      status: "complete",
      answerStatus: passages ? "passages_only" : partialCheck ? "partial" : "verified",
      provider,
      model,
      fallbackReason: passages ? "No AI model was reachable just now." : fallbackReason,
      citations: cited,
      verification: {
        status: passages ? "passages_only" : partialCheck ? "partial" : "verified",
        checkedSentences: 5,
        flagged: partialCheck
          ? [
              {
                text: "The 30 days start on the day the notice is received.",
                markers: [1],
                flags: ["weak_support"],
                detail: "Source [1] doesn't say when the 30 days start counting.",
              },
            ]
          : [],
        notes: [],
      },
    });
    sse.send({ type: "final", message: strip(assistant) });
    sse.end();
  } catch {
    sse.end();
  }
}

function strip(message) {
  const { clientId, ...rest } = message;
  void clientId;
  return rest;
}

/* ------------------------------------------------------------------------------------------ */
/* system                                                                                     */
/* ------------------------------------------------------------------------------------------ */

const LOCAL_OPTIONS = [
  {
    name: "qwen2.5:3b",
    label: "Qwen 2.5 (3B)",
    sizeLabel: "1.9 GB",
    description: "Fast and light. A good default for most computers.",
    recommended: true,
  },
  {
    name: "llama3.2:3b",
    label: "Llama 3.2 (3B)",
    sizeLabel: "2.0 GB",
    description: "Similar size, friendly writing style.",
    recommended: false,
  },
  {
    name: "qwen2.5:7b",
    label: "Qwen 2.5 (7B)",
    sizeLabel: "4.7 GB",
    description: "Better answers, needs more memory (8 GB+ free RAM).",
    recommended: false,
  },
];

function systemStatus(account) {
  const localOnly = account.user.privacyMode === "local_only";
  const keyFor = (id) => account.settings.providers.find((p) => p.provider === id);
  const cloud = (id, label, model, role) => {
    const key = keyFor(id);
    const configured = key.hasUserKey || key.serverKeyAvailable;
    return {
      id,
      label,
      model: key.hasUserKey && key.model ? key.model : model,
      state: localOnly ? "disabled_by_privacy" : configured ? (id === "openai" ? "cooling_down" : "ready") : "not_configured",
      detail: localOnly
        ? "Off while local-only mode is on"
        : !configured
          ? "Add an API key under Advanced to use it"
          : id === "openai"
            ? "Paused for a minute after repeated errors"
            : null,
      role,
      keySource: key.hasUserKey ? "user" : key.serverKeyAvailable ? "server" : null,
    };
  };
  const installed = account.localModel.installed.includes(account.localModel.activeModel);
  const providers = account.settings.order.map((id, index) => {
    const role = index === 0 ? "primary" : "backup";
    if (id === "anthropic") return cloud(id, "Claude", "claude-opus-5-5", role);
    if (id === "openai") return cloud(id, "OpenAI", "gpt-6.2-sol", role);
    if (id === "xai") return cloud(id, "Grok", "grok-4.7", role);
    if (id === "groq") return cloud(id, "Groq", "openai/gpt-oss-120b", role);
    return {
      id: "ollama",
      label: "Local model",
      model: `${account.localModel.activeModel} (local)`,
      state: installed ? "ready" : "not_configured",
      detail: installed ? `${account.localModel.activeModel}, running on this server` : "Install a local model below",
      role: "local",
      keySource: null,
    };
  });
  providers.push({
    id: "extractive",
    label: "Passages only",
    model: "Passages only",
    state: "ready",
    detail: null,
    role: "last_resort",
    keySource: null,
  });
  return {
    deployment: "docker",
    providers,
    localLlm: {
      enabled: true,
      reachable: true,
      activeModel: account.localModel.activeModel,
      installedModels: account.localModel.installed,
      options: LOCAL_OPTIONS,
      allowInstall: true,
    },
    embeddings: { provider: "local", model: "Xenova/bge-small-en-v1.5", ready: true },
    reranker: { enabled: true, model: "Xenova/ms-marco-MiniLM-L-6-v2", ready: true },
    ocr: { enabled: true },
    limits: { maxUploadMb: 50, allowedKinds: ["pdf", "docx", "txt", "md", "csv", "xlsx"] },
  };
}

async function streamPull(account, model, res) {
  const sse = openSse(res);
  const total = model.includes("7b") ? 4_700_000_000 : 1_900_000_000;
  sse.send({ type: "progress", status: "pulling manifest", completed: null, total: null });
  await sleep(700);
  const steps = 40;
  for (let i = 1; i <= steps; i++) {
    if (sse.closed) return;
    sse.send({
      type: "progress",
      status: "pulling 6a0746a1ec1a",
      completed: Math.round((total * i) / steps),
      total,
    });
    await sleep(250);
  }
  sse.send({ type: "progress", status: "verifying sha256 digest", completed: null, total: null });
  await sleep(600);
  sse.send({ type: "progress", status: "writing manifest", completed: null, total: null });
  await sleep(300);
  if (!account.localModel.installed.includes(model)) account.localModel.installed.push(model);
  sse.send({ type: "done", model });
  sse.end();
}

/* ------------------------------------------------------------------------------------------ */
/* router                                                                                     */
/* ------------------------------------------------------------------------------------------ */

async function handle(req, res) {
  const url = new URL(req.url ?? "/", "http://mock");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method ?? "GET";
  const parts = path.split("/").filter(Boolean); // ["api", ...]

  if (parts[0] !== "api") return fail(res, 404, "not_found", "Not found.");
  const route = parts.slice(1);

  if (method === "GET" && route[0] === "health") return send(res, 200, { ok: true, db: true });

  // ---- auth (no session needed) ----
  if (route[0] === "auth" && method === "POST" && route[1] === "signup") {
    const body = await readJson(req);
    const email = String(body?.email ?? "").trim().toLowerCase();
    const name = String(body?.name ?? "").trim();
    const password = String(body?.password ?? "");
    if (!email || !name || password.length < 8) {
      return fail(res, 400, "validation_failed", "Please fill in your name, a valid email and a password of 8+ characters.");
    }
    if (accountsByEmail.has(email) || email === "taken@example.com") {
      return fail(res, 409, "conflict", "An account with this email already exists.");
    }
    await sleep(500);
    const token = randomUUID();
    const user = { id: randomUUID(), email, name, privacyMode: "standard", createdAt: now() };
    sessions.set(token, emptyAccount(user, password));
    accountsByEmail.set(email, token);
    return send(res, 201, user, { "Set-Cookie": sessionCookie(token) });
  }
  if (route[0] === "auth" && method === "POST" && route[1] === "login") {
    const body = await readJson(req);
    const email = String(body?.email ?? "").trim().toLowerCase();
    const token = accountsByEmail.get(email);
    const account = token ? sessions.get(token) : null;
    await sleep(400);
    if (!account || account.password !== body?.password) {
      return fail(res, 401, "unauthorized", "Email or password is incorrect.");
    }
    return send(res, 200, account.user, { "Set-Cookie": sessionCookie(token) });
  }
  if (route[0] === "auth" && method === "POST" && route[1] === "logout") {
    return send(res, 204, null, { "Set-Cookie": "dc_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" });
  }

  // ---- everything else needs a session ----
  const token = cookieToken(req);
  const account = token ? sessions.get(token) : null;
  if (!account) return fail(res, 401, "unauthorized", "Please sign in to continue.");

  if (route[0] === "auth" && route[1] === "me") {
    if (method === "GET") return send(res, 200, account.user);
    if (method === "PATCH") {
      const body = await readJson(req);
      if (typeof body?.name === "string" && body.name.trim()) account.user.name = body.name.trim().slice(0, 80);
      if (body?.privacyMode === "standard" || body?.privacyMode === "local_only") account.user.privacyMode = body.privacyMode;
      return send(res, 200, account.user);
    }
    if (method === "DELETE") {
      const body = await readJson(req);
      if (body?.confirm !== "DELETE") return fail(res, 400, "validation_failed", "Type DELETE to confirm.");
      sessions.delete(token);
      accountsByEmail.delete(account.user.email);
      return send(res, 204, null, { "Set-Cookie": "dc_session=; Path=/; Max-Age=0" });
    }
  }

  // ---- documents ----
  if (route[0] === "documents") {
    for (const doc of account.documents) tick(account, doc);
    if (method === "GET" && route.length === 1) {
      const list = [...account.documents]
        .filter((d) => d.versions.some((v) => v.status !== "uploading"))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(toDocumentDTO);
      return send(res, 200, list);
    }
    if (method === "POST" && route[1] === "match") {
      const body = await readJson(req);
      const duplicate = account.documents.find((d) => d.sha256s.includes(body?.sha256));
      const wanted = normalizeName(String(body?.filename ?? ""));
      const candidate =
        !duplicate && wanted.length >= 4
          ? account.documents.find((d) => {
              const have = normalizeName(d.title);
              return have.length >= 4 && (have.includes(wanted) || wanted.includes(have));
            })
          : null;
      return send(res, 200, {
        duplicate: duplicate ? toDocumentDTO(duplicate) : null,
        versionCandidate: candidate ? toDocumentDTO(candidate) : null,
      });
    }
    const doc = account.documents.find((d) => d.id === route[1]);
    if (!doc) return fail(res, 404, "not_found", "Document not found.");
    if (method === "GET" && route.length === 2) return send(res, 200, toDetailDTO(doc));
    if (method === "DELETE" && route.length === 2) {
      redactCitations(account, (c) => c.documentId === doc.id);
      account.documents = account.documents.filter((d) => d !== doc);
      return send(res, 204, null);
    }
    if (method === "POST" && route[2] === "reprocess" && route.length === 3) {
      if (doc.versions.some((v) => ["uploading", "queued", "processing"].includes(v.status))) {
        return fail(res, 409, "conflict", "A version of this document is still being processed. Try again when it's ready.");
      }
      const current = doc.versions.find((v) => v.status === "ready");
      if (!current) return fail(res, 409, "conflict", "This document has no version that is ready, so there is nothing to split again.");
      // Same file, no upload: a new queued version, exactly like right after uploading one.
      const n = Math.max(0, ...doc.versions.map((v) => v.versionNumber)) + 1;
      doc.versions.push(
        version(doc.id, n, current.filename, current.fileKind, current.sizeBytes, {
          status: "queued",
          stage: "queued",
          progress: 0,
          processedAt: null,
          createdAt: now(),
          pageCount: current.pageCount,
          warnings: current.warnings,
        }),
      );
      doc.updatedAt = now();
      doc.simulate = {
        start: Date.now(),
        duration: 14_000,
        from: 0,
        queueMs: 1500,
        resplit: { chunkCount: current.chunkCount, chunkTokens: current.chunking?.chunkTokens ?? RAG_DEFAULTS.chunkTokens },
      };
      await sleep(400);
      return send(res, 200, toDocumentDTO(doc));
    }
    if (route[2] === "versions") {
      const v = doc.versions.find((x) => x.id === route[3]);
      if (!v) return fail(res, 404, "not_found", "Version not found.");
      if (method === "DELETE" && route.length === 4) {
        if (v.status === "ready") return fail(res, 409, "conflict", "This is the version in use. Delete the document instead.");
        redactCitations(account, (c) => c.versionId === v.id);
        doc.versions = doc.versions.filter((x) => x !== v);
        return send(res, 204, null);
      }
      if (method === "POST" && route[4] === "retry") {
        if (v.status !== "failed") return fail(res, 409, "conflict", "Only failed versions can be retried.");
        Object.assign(v, { status: "queued", stage: "queued", progress: 0, error: null });
        doc.simulate = { start: Date.now(), duration: 25_000, from: 0, queueMs: 2500 };
        return send(res, 200, toDocumentDTO(doc));
      }
      if (method === "GET" && route[4] === "file") {
        res.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Disposition": `inline; filename="${encodeURIComponent(v.filename)}"`,
          "Cache-Control": "private, no-store",
        });
        res.end(tinyPdf(doc.title));
        return;
      }
    }
  }

  // ---- uploads ----
  if (route[0] === "uploads") {
    if (method === "POST" && route.length === 1) {
      const body = await readJson(req);
      const filename = String(body?.filename ?? "file");
      const ext = (filename.split(".").pop() ?? "").toLowerCase();
      const kind = ext === "markdown" ? "md" : ext;
      if (ext === "doc" || ext === "xls") {
        return fail(res, 415, "unsupported_file_type", `Please save it as .${ext}x and upload again.`);
      }
      if (!["pdf", "docx", "txt", "md", "csv", "xlsx"].includes(kind)) {
        return fail(res, 415, "unsupported_file_type", "This file type isn't supported.");
      }
      const size = Number(body?.sizeBytes ?? 0);
      if (size > 50 * 1024 * 1024) return fail(res, 413, "payload_too_large", "This file is larger than the 50 MB limit.");
      let doc = body?.documentId ? account.documents.find((d) => d.id === body.documentId) : null;
      if (body?.documentId && !doc) return fail(res, 404, "not_found", "Document not found.");
      const isNew = !doc;
      if (!doc) {
        doc = makeDoc({
          title: filename.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " "),
          createdAt: now(),
          updatedAt: now(),
          versions: [],
        });
        doc.id = randomUUID();
        account.documents.push(doc);
      }
      const n = Math.max(0, ...doc.versions.map((v) => v.versionNumber)) + 1;
      const v = version(doc.id, n, filename, kind, size, {
        status: "uploading",
        stage: null,
        progress: 0,
        processedAt: null,
        createdAt: now(),
      });
      doc.versions.push(v);
      const partSize = 3 * 1024 * 1024;
      account.uploads.set(v.id, { doc, version: v, sha256: body?.sha256, received: new Map(), isNew });
      return send(res, 201, {
        uploadId: v.id,
        documentId: doc.id,
        versionNumber: n,
        partSize,
        totalParts: Math.max(1, Math.ceil(size / partSize)),
      });
    }
    const upload = account.uploads.get(route[1]);
    if (!upload) return fail(res, 404, "not_found", "Upload not found.");
    if (method === "PUT" && route[2] === "parts") {
      const bytes = await readBody(req);
      upload.received.set(Number(route[3]), bytes.length);
      await sleep(150);
      return send(res, 204, null);
    }
    if (method === "POST" && route[2] === "complete") {
      const total = [...upload.received.values()].reduce((a, b) => a + b, 0);
      if (total !== upload.version.sizeBytes) {
        return fail(res, 400, "upload_incomplete", "Some parts of the file didn't arrive. Please try again.");
      }
      const duplicate = account.documents.find((d) => d.sha256s.includes(upload.sha256));
      if (duplicate) {
        upload.doc.versions = upload.doc.versions.filter((v) => v !== upload.version);
        if (upload.isNew) account.documents = account.documents.filter((d) => d !== upload.doc);
        account.uploads.delete(route[1]);
        return fail(res, 409, "duplicate_document", "You've already uploaded this file.", { documentId: duplicate.id });
      }
      upload.doc.sha256s.push(upload.sha256);
      Object.assign(upload.version, { status: "queued", stage: "queued", progress: 0 });
      upload.doc.updatedAt = now();
      upload.doc.simulate = { start: Date.now(), duration: 14_000, from: 0, queueMs: 1500 };
      account.uploads.delete(route[1]);
      return send(res, 200, { document: toDocumentDTO(upload.doc) });
    }
    if (method === "DELETE" && route.length === 2) {
      upload.doc.versions = upload.doc.versions.filter((v) => v !== upload.version);
      if (upload.isNew) account.documents = account.documents.filter((d) => d !== upload.doc);
      account.uploads.delete(route[1]);
      return send(res, 204, null);
    }
  }

  // ---- conversations ----
  if (route[0] === "conversations") {
    const toDTO = (c) => ({ id: c.id, title: c.title, documentIds: c.documentIds, createdAt: c.createdAt, updatedAt: c.updatedAt });
    if (method === "GET" && route.length === 1) {
      return send(res, 200, [...account.conversations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(toDTO));
    }
    if (method === "POST" && route.length === 1) {
      const body = await readJson(req);
      const conversation = {
        id: randomUUID(),
        title: String(body?.title ?? "").slice(0, 60) || "New chat",
        documentIds: Array.isArray(body?.documentIds) && body.documentIds.length > 0 ? body.documentIds : null,
        createdAt: now(),
        updatedAt: now(),
        messages: [],
      };
      account.conversations.push(conversation);
      return send(res, 201, toDTO(conversation));
    }
    const conversation = account.conversations.find((c) => c.id === route[1]);
    if (!conversation) return fail(res, 404, "not_found", "Conversation not found.");
    if (method === "GET" && route.length === 2) {
      return send(res, 200, { conversation: toDTO(conversation), messages: conversation.messages.map(strip) });
    }
    if (method === "PATCH" && route.length === 2) {
      const body = await readJson(req);
      if (typeof body?.title === "string" && body.title.trim()) conversation.title = body.title.trim().slice(0, 120);
      if (body && "documentIds" in body) {
        conversation.documentIds = Array.isArray(body.documentIds) && body.documentIds.length > 0 ? body.documentIds : null;
      }
      return send(res, 200, toDTO(conversation));
    }
    if (method === "DELETE" && route.length === 2) {
      account.conversations = account.conversations.filter((c) => c !== conversation);
      return send(res, 204, null);
    }
    if (method === "POST" && route[2] === "messages") {
      const body = await readJson(req);
      if (!body || typeof body.content !== "string" || !body.content.trim()) {
        return fail(res, 400, "validation_failed", "Please type a question.");
      }
      return streamAnswer(account, conversation, body, res);
    }
  }

  // ---- system ----
  if (route[0] === "system") {
    if (method === "GET" && route[1] === "status") return send(res, 200, systemStatus(account));
    if (method === "POST" && route[1] === "local-model" && route[2] === "pull") {
      const body = await readJson(req);
      if (!LOCAL_OPTIONS.some((o) => o.name === body?.model)) {
        return fail(res, 400, "validation_failed", "That model isn't one of the offered options.");
      }
      return streamPull(account, body.model, res);
    }
    if (method === "POST" && route[1] === "local-model" && route[2] === "active") {
      const body = await readJson(req);
      if (!account.localModel.installed.includes(body?.model)) {
        return fail(res, 400, "validation_failed", "Install the model first.");
      }
      account.localModel.activeModel = body.model;
      return send(res, 200, systemStatus(account).localLlm);
    }
  }

  // ---- AI settings ----
  if (route[0] === "settings" && route[1] === "ai") {
    if (method === "GET" && route.length === 2) return send(res, 200, account.settings);
    if (method === "PUT" && route[2] === "order") {
      const body = await readJson(req);
      const valid = ["anthropic", "openai", "xai", "groq", "ollama"];
      if (!Array.isArray(body?.order) || !body.order.every((p) => valid.includes(p))) {
        return fail(res, 400, "validation_failed", "Invalid order.");
      }
      account.settings.order = body.order;
      return send(res, 200, account.settings);
    }
    if (route[2] === "providers") {
      const key = account.settings.providers.find((p) => p.provider === route[3]);
      if (!key) return fail(res, 404, "not_found", "Unknown provider.");
      if (method === "POST" && route[4] === "test") {
        const body = await readJson(req);
        await sleep(900);
        const apiKey = body?.apiKey ?? (key.hasUserKey ? "saved" : key.serverKeyAvailable ? "server" : "");
        const model = body?.model || key.model || key.defaultModel;
        if (!apiKey || String(apiKey).includes("bad")) return send(res, 200, { ok: false, message: "Invalid API key.", model });
        return send(res, 200, { ok: true, message: `Key works — ${model} replied.`, model });
      }
      if (method === "PUT" && route.length === 4) {
        const body = await readJson(req);
        await sleep(900);
        if (body?.apiKey && String(body.apiKey).includes("bad")) {
          return fail(res, 400, "bad_request", "That key didn't work: Invalid API key.");
        }
        if (body?.apiKey) {
          key.hasUserKey = true;
          key.last4 = `…${String(body.apiKey).slice(-4)}`;
        }
        if (body && "model" in body) key.model = body.model || null;
        key.updatedAt = now();
        return send(res, 200, key);
      }
      if (method === "DELETE" && route.length === 4) {
        Object.assign(key, { hasUserKey: false, last4: null, model: null, updatedAt: null });
        return send(res, 204, null);
      }
    }
  }

  // ---- search settings ----
  if (route[0] === "settings" && route[1] === "rag" && route.length === 2) {
    if (method === "GET") return send(res, 200, ragSettingsDTO(account));
    if (method === "PUT") {
      const body = await readJson(req);
      await sleep(400);
      const problem = ragSettingsProblem(body);
      if (problem) {
        return fail(res, 400, "validation_failed", `Please check your input — ${problem.field}: ${problem.message}`, {
          fields: { [problem.field]: problem.message },
        });
      }
      const values = Object.fromEntries(RAG_KEYS.map((key) => [key, body[key]]));
      // Saving the defaults is the same as resetting: "customized" means "differs from the defaults".
      account.ragSettings = RAG_KEYS.every((key) => values[key] === RAG_DEFAULTS[key]) ? null : values;
      return send(res, 200, ragSettingsDTO(account));
    }
    if (method === "DELETE") {
      await sleep(300);
      account.ragSettings = null;
      return send(res, 204, null);
    }
  }

  return fail(res, 404, "not_found", "Not found.");
}

const server = createServer((req, res) => {
  const started = Date.now();
  handle(req, res)
    .catch((err) => {
      console.error("[mock-api] handler error:", err instanceof Error ? err.message : err);
      if (!res.headersSent) fail(res, 500, "internal", "Something went wrong on our side. Please try again.");
      else res.end();
    })
    .finally(() => {
      if (process.env.MOCK_LOG) console.log(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - started}ms`);
    });
});

server.listen(PORT, () => {
  console.log(`[mock-api] DocsChat mock API on http://localhost:${PORT} (seeded login: alex@example.com / password123)`);
  console.log(`[mock-api] started ${new Date(startedAt).toISOString()}`);
});
