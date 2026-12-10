#!/usr/bin/env node
/**
 * Visual QA: captures every screen and key state against the mock API.
 *
 *   node scripts/mock-api.mjs &                                  # :4100
 *   API_INTERNAL_URL=http://localhost:4100 npx next dev -p 3100 &
 *   node scripts/screenshots.mjs [outDir] [filter]
 *
 * BASE_URL (default http://localhost:3100) and API_URL (default http://localhost:4100) override
 * the targets. Each shot is taken at 1440x900 and 390x844.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const BASE = process.env.BASE_URL ?? "http://localhost:3100";
const API = process.env.API_URL ?? "http://localhost:4100";
const OUT = process.argv[2] ?? "screenshots";
const FILTER = process.argv[3] ?? "";
const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
];

async function apiGet(path, token = "demo") {
  const res = await fetch(`${API}${path}`, { headers: { cookie: `dc_session=${token}` } });
  if (!res.ok) throw new Error(`${path} → ${res.status}`);
  return res.json();
}

async function settle(page, ms = 600) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const conversations = await apiGet("/api/conversations");
  const documents = await apiGet("/api/documents");
  const conv = (prefix) => conversations.find((c) => c.title.startsWith(prefix))?.id;
  const doc = (prefix) => documents.find((d) => d.title.startsWith(prefix))?.id;

  /** @type {Array<{ name: string; auth?: string | null; run: (page: import("@playwright/test").Page, vp: { name: string }) => Promise<void> }>} */
  const shots = [
    { name: "landing", auth: null, run: async (page) => void (await page.goto(BASE)) },
    { name: "login", auth: null, run: async (page) => void (await page.goto(`${BASE}/login`)) },
    {
      name: "login-error",
      auth: null,
      run: async (page) => {
        await page.goto(`${BASE}/login`);
        await page.getByLabel("Email").fill("alex@example.com");
        await page.getByLabel("Password", { exact: true }).fill("wrong-password");
        await page.getByRole("button", { name: /log in/i }).click();
        await page.getByRole("alert").waitFor();
      },
    },
    { name: "signup", auth: null, run: async (page) => void (await page.goto(`${BASE}/signup`)) },
    { name: "chat-new", run: async (page) => void (await page.goto(`${BASE}/chat`)) },
    { name: "chat-verified-partial", run: async (page) => void (await page.goto(`${BASE}/chat/${conv("Vacation")}`)) },
    {
      name: "chat-citation-peek",
      run: async (page, vp) => {
        await page.goto(`${BASE}/chat/${conv("Vacation")}`);
        await settle(page);
        const chip = page.locator("[data-citation]").first();
        if (vp.name === "desktop") await chip.hover();
        else await chip.focus();
        await page.waitForTimeout(900);
      },
    },
    {
      name: "chat-source-drawer",
      run: async (page) => {
        await page.goto(`${BASE}/chat/${conv("Vacation")}`);
        await settle(page);
        await page.locator("[data-citation]").nth(1).click();
        await page.getByRole("dialog").waitFor();
      },
    },
    {
      name: "chat-flagged-open",
      run: async (page) => {
        await page.goto(`${BASE}/chat/${conv("Vacation")}`);
        await settle(page);
        await page.getByRole("button", { name: /sentence/i }).last().click();
      },
    },
    { name: "chat-outdated", run: async (page) => void (await page.goto(`${BASE}/chat/${conv("Notice")}`)) },
    { name: "chat-table-notfound", run: async (page) => void (await page.goto(`${BASE}/chat/${conv("Q3")}`)) },
    { name: "chat-passages-redacted", run: async (page) => void (await page.goto(`${BASE}/chat/${conv("Security")}`)) },
    {
      name: "chat-streaming",
      run: async (page) => {
        await page.goto(`${BASE}/chat/${conv("Password")}`);
        await settle(page);
        const box = page.getByRole("textbox", { name: "Your question" });
        await box.fill("What is the notice period, slow please?");
        await box.press("Enter");
        await page.waitForTimeout(9000);
      },
    },
    {
      name: "chat-stream-done",
      run: async (page) => {
        await page.goto(`${BASE}/chat/${conv("Password")}`);
        await settle(page);
        const box = page.getByRole("textbox", { name: "Your question" });
        await box.fill("Use the fallback: what is the notice period?");
        await box.press("Enter");
        await page.waitForTimeout(12000);
      },
    },
    {
      name: "chat-scope-picker",
      run: async (page) => {
        await page.goto(`${BASE}/chat`);
        await settle(page);
        await page.getByRole("button", { name: /search in/i }).first().click();
        await page.waitForTimeout(500);
      },
    },
    { name: "documents", run: async (page) => void (await page.goto(`${BASE}/documents`)) },
    {
      name: "document-drawer",
      run: async (page) => {
        await page.goto(`${BASE}/documents?doc=${doc("Employee")}`);
        await page.getByRole("dialog").waitFor();
      },
    },
    {
      name: "document-drawer-processing",
      run: async (page) => {
        await page.goto(`${BASE}/documents?doc=${doc("Office")}`);
        await page.getByRole("dialog").waitFor();
      },
    },
    {
      name: "document-drawer-warnings",
      run: async (page) => {
        await page.goto(`${BASE}/documents?doc=${doc("Information")}`);
        await page.getByRole("dialog").waitFor();
        await page.getByRole("dialog").getByText("Good to know").scrollIntoViewIfNeeded().catch(() => {});
      },
    },
    {
      name: "document-delete-confirm",
      run: async (page) => {
        await page.goto(`${BASE}/documents?doc=${doc("Employee")}`);
        await page.getByRole("dialog").waitFor();
        await settle(page, 300);
        await page.getByRole("dialog").getByRole("button", { name: /^delete/i }).last().click();
        await page.getByRole("alertdialog").or(page.getByText("This can't be undone.")).first().waitFor();
      },
    },
    { name: "settings", run: async (page) => void (await page.goto(`${BASE}/settings`)) },
    {
      name: "settings-advanced",
      run: async (page) => {
        await page.goto(`${BASE}/settings`);
        await settle(page);
        await page.getByRole("button", { name: /use your own api keys/i }).click();
        await page.waitForTimeout(500);
        await page.getByText("Provider order").scrollIntoViewIfNeeded().catch(() => {});
      },
    },
    {
      name: "mobile-nav",
      run: async (page, vp) => {
        await page.goto(`${BASE}/chat`);
        await settle(page);
        if (vp.name === "mobile") {
          await page.getByRole("button", { name: /open menu|menu/i }).first().click();
          await page.getByRole("dialog").waitFor();
        }
      },
    },
    { name: "not-found", run: async (page) => void (await page.goto(`${BASE}/this-page-does-not-exist`)) },
    { name: "chat-missing", run: async (page) => void (await page.goto(`${BASE}/chat/00000000-0000-4000-8000-000000000000`)) },
    { name: "empty-chat", auth: "fresh", run: async (page) => void (await page.goto(`${BASE}/chat`)) },
    { name: "empty-documents", auth: "fresh", run: async (page) => void (await page.goto(`${BASE}/documents`)) },
  ];

  // A brand-new empty account for empty states.
  const signup = await fetch(`${API}/api/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: `qa-${Date.now()}@example.com`, name: "Sam Rivera", password: "password123" }),
  });
  const freshToken = /dc_session=([^;]+)/.exec(signup.headers.get("set-cookie") ?? "")?.[1] ?? "";

  const browser = await chromium.launch();
  try {
    for (const vp of VIEWPORTS) {
      for (const shot of shots) {
        if (FILTER && !shot.name.includes(FILTER)) continue;
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 1,
          reducedMotion: "no-preference",
        });
        const token = shot.auth === undefined ? "demo" : shot.auth === "fresh" ? freshToken : null;
        if (token) {
          await context.addCookies([{ name: "dc_session", value: token, url: BASE }]);
        }
        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", (err) => errors.push(err.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") errors.push(msg.text());
        });
        try {
          await shot.run(page, vp);
          await settle(page, 700);
          const file = join(OUT, `${shot.name}-${vp.name}.png`);
          await page.screenshot({ path: file });
          console.log(`✓ ${file}${errors.length ? `  (console errors: ${errors.slice(0, 3).join(" | ")})` : ""}`);
        } catch (err) {
          console.log(`✗ ${shot.name}-${vp.name}: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
          await page.screenshot({ path: join(OUT, `${shot.name}-${vp.name}-FAILED.png`) }).catch(() => {});
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
