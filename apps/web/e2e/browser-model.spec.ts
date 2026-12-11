import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect, test as base } from "@playwright/test";

/**
 * The AI model in the browser, for real: install it (a download of about 0.5 GB), switch cloud AI
 * off, ask a question. The server can then only quote passages, and the browser model writes the
 * answer from them on this machine.
 *
 * Opt-in because of the download and the time a processor-only machine needs:
 *   E2E_BROWSER_MODEL=1 npm run e2e -- browser-model
 *
 * What a tiny model writes is not something a test can dictate. What the product promises is: if
 * its answer passes the server's check it replaces the passages, and if not the passages stay and
 * the screen says why. Both outcomes are asserted, and the one that happened is reported.
 */

// A normal test page behaves like a private window: the browser lets the model download and then
// refuses to store 0.5 GB, and the app (rightly) reports that the install failed. So this test gets
// a real profile on disk, like a user's browser.
const test = base.extend({
  context: async ({ baseURL }, provide) => {
    const profile = await mkdtemp(join(tmpdir(), "docschat-browser-model-"));
    const context = await chromium.launchPersistentContext(profile, {
      baseURL,
      // Containers give Chromium a tiny /dev/shm; a model of this size needs the flag there.
      args: ["--disable-dev-shm-usage"],
    });
    await provide(context);
    await context.close();
    await rm(profile, { recursive: true, force: true });
  },
  page: async ({ context }, provide) => {
    await provide(context.pages()[0] ?? (await context.newPage()));
  },
});

test.skip(!process.env.E2E_BROWSER_MODEL, "set E2E_BROWSER_MODEL=1 to run (downloads about 0.5 GB)");

const READY_TIMEOUT = 4 * 60_000;
const INSTALL_TIMEOUT = 15 * 60_000;
const ANSWER_TIMEOUT = 3 * 60_000;
const REWRITE_TIMEOUT = 7 * 60_000;

const SENTENCE = "The support desk is open from 9:30 to 17:45 on weekdays.";
const FILE = {
  name: "office-hours.txt",
  mimeType: "text/plain",
  buffer: Buffer.from(`Office hours\n\n${SENTENCE} The door code for the Lisbon office is 4417.\n`, "utf8"),
};

const account = {
  name: "Browser Model Tester",
  email: `e2e-browser-${Date.now().toString(36)}@example.com`,
  password: "correct-horse-battery-staple",
};

test("the model in the browser writes a checked answer, or the passages stay", async ({ page }) => {
  test.setTimeout(35 * 60_000);

  await page.goto("/signup");
  await page.getByLabel("Your name").fill(account.name);
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.locator("form button[type=submit]").click();
  await expect(page).toHaveURL(/\/chat/, { timeout: 30_000 });

  await page.goto("/documents");
  await page.locator("input[type=file]").first().setInputFiles(FILE);
  await expect(page.getByLabel("Your documents").getByText("Ready", { exact: true })).toBeVisible({
    timeout: READY_TIMEOUT,
  });

  await test.step("install the model in this browser", async () => {
    await page.goto("/settings");
    await page.getByRole("button", { name: "Install in this browser" }).click();
    await expect(page.getByText("The AI model is installed in this browser")).toBeVisible({
      timeout: INSTALL_TIMEOUT,
    });
    await expect(page.getByRole("switch", { name: "Use it when no other AI model can answer" })).toBeChecked();
  });

  await test.step("switch cloud AI off", async () => {
    await page.locator("#privacy-switch").click();
    await expect(page.getByText("Local-only mode is on", { exact: true })).toBeVisible({ timeout: 15_000 });
  });

  await test.step("ask: passages first, then the browser model's answer or a reason", async () => {
    // Through the sidebar, as a user would: the model loaded by the install stays in memory.
    await page.locator('a[href="/chat"]:visible').first().click();
    await expect(page).toHaveURL(/\/chat/);
    const conversation = page.getByLabel("Conversation");
    await page.locator("#composer").fill("When is the support desk open?");
    await page.getByRole("button", { name: "Send question" }).click();
    // No model on the server may read the document now, so the first answer is the quoted passages.
    await expect(conversation.getByText("Passages only", { exact: true })).toBeVisible({ timeout: ANSWER_TIMEOUT });
    await expect(conversation).toContainText("9:30");

    const written = conversation.getByText("Qwen2.5 0.5B (in your browser)");
    const kept = conversation.getByText(/passages are shown (instead|as they are)/);
    await expect(written.or(kept).first()).toBeVisible({ timeout: REWRITE_TIMEOUT });

    if (await written.isVisible()) {
      test.info().annotations.push({ type: "outcome", description: "the browser model's answer passed the check" });
      await expect(conversation.getByText(/^(Verified|Partially verified)$/)).toHaveCount(1);
      await expect(conversation.getByText("Passages only", { exact: true })).toHaveCount(0);
      await expect(conversation).toContainText("9:30");
      // The answer still cites the file's own text.
      await page.getByRole("button", { name: /^Source 1:/ }).first().click();
      const drawer = page.getByRole("dialog");
      await expect(drawer).toContainText(SENTENCE);
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
      // And it is what the server stored: a reload shows the same answer.
      await page.reload();
      await expect(page.getByLabel("Conversation").getByText("Qwen2.5 0.5B (in your browser)")).toBeVisible({
        timeout: 30_000,
      });
    } else {
      test.info().annotations.push({ type: "outcome", description: "the answer did not pass the check; passages kept" });
      await expect(conversation.getByText("Passages only", { exact: true })).toBeVisible();
      await expect(conversation).toContainText("9:30");
    }
  });

  // Leave nothing behind.
  await page.goto("/settings");
  await page.getByRole("button", { name: "Delete my account" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByPlaceholder("DELETE").fill("DELETE");
  await dialog.getByRole("button", { name: "Delete everything" }).click();
  await expect(page.getByText("Your account was deleted")).toBeVisible({ timeout: 15_000 });
});
