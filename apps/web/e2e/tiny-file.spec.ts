import { expect, test } from "@playwright/test";

/**
 * The smallest possible document: one page, two sentences. The answer has to come from that text,
 * and the source panel has to show that text and nothing else. A passage that is not in the file
 * is the worst thing this product could show.
 */

const READY_TIMEOUT = 4 * 60_000;
const ANSWER_TIMEOUT = 3 * 60_000;
const STATUS_LABEL = /^(Verified|Partially verified|Unverified|Passages only|Not in your documents)$/;

const SENTENCE = "The support desk is open from 9:30 to 17:45 on weekdays.";
const FILE = {
  name: "office-hours.txt",
  mimeType: "text/plain",
  buffer: Buffer.from(`Office hours\n\n${SENTENCE} The door code for the Lisbon office is 4417.\n`, "utf8"),
};

const account = {
  name: "Tiny Tester",
  email: `e2e-tiny-${Date.now().toString(36)}@example.com`,
  password: "correct-horse-battery-staple",
};

test("a one-page file is answered from its own text, and the source shows that text", async ({ page }) => {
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

  await page.goto("/chat");
  const conversation = page.getByLabel("Conversation");
  await page.locator("#composer").fill("When is the support desk open?");
  await page.getByRole("button", { name: "Send question" }).click();
  await expect(conversation.getByText(STATUS_LABEL)).toHaveCount(1, { timeout: ANSWER_TIMEOUT });
  await expect(conversation).toContainText("9:30");

  await page.getByRole("button", { name: /^Source 1:/ }).first().click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toContainText(SENTENCE);
  await expect(drawer).toContainText("office-hours");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();

  // Leave nothing behind.
  await page.goto("/settings");
  await page.getByRole("button", { name: "Delete my account" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByPlaceholder("DELETE").fill("DELETE");
  await dialog.getByRole("button", { name: "Delete everything" }).click();
  await expect(page.getByText("Your account was deleted")).toBeVisible({ timeout: 15_000 });
});
