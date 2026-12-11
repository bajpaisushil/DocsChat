import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The whole product in one journey, against a real stack: sign up, upload, read the overview, ask
 * and check a source, replace the document with a newer version, change the search settings and
 * split the document again with them, delete it, sign out, then delete the account.
 *
 * It makes no assumption about which AI answers (Claude, a local model, or none at all): with no
 * model the answer is "Passages only", which still carries citations. What it does insist on is
 * the product's promises: a visible source for every answer, the new version's numbers after a
 * re-upload, and nothing left behind after a delete.
 */

const FIXTURES = fileURLToPath(new URL("../../api/test/fixtures/", import.meta.url));
const READY_TIMEOUT = 4 * 60_000;
const ANSWER_TIMEOUT = 3 * 60_000;
const STATUS_LABEL = /^(Verified|Partially verified|Unverified|Passages only|Not in your documents)$/;

const account = {
  name: "Erin Tester",
  email: `e2e-${Date.now().toString(36)}@example.com`,
  password: "correct-horse-battery-staple",
};

async function ask(page: Page, question: string): Promise<Locator> {
  const conversation = page.getByLabel("Conversation");
  const before = await conversation.getByText(STATUS_LABEL).count();
  await page.locator("#composer").fill(question);
  await page.getByRole("button", { name: "Send question" }).click();
  // The answer is finished when its status badge appears.
  await expect(conversation.getByText(STATUS_LABEL)).toHaveCount(before + 1, { timeout: ANSWER_TIMEOUT });
  return conversation;
}

async function logIn(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.locator("form button[type=submit]").click();
}

test("sign up, upload, ask with sources, replace with a new version, tune the search, delete", async ({ page }) => {
  await test.step("the landing page leads to sign-up", async () => {
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Ask your documents");
    await page.getByRole("link", { name: /get started/i }).first().click();
    await expect(page).toHaveURL(/\/signup/);
  });

  await test.step("signing up opens an empty chat", async () => {
    await page.getByLabel("Your name").fill(account.name);
    await page.getByLabel("Email").fill(account.email);
    await page.getByLabel("Password", { exact: true }).fill(account.password);
    await page.locator("form button[type=submit]").click();
    await expect(page).toHaveURL(/\/chat/, { timeout: 30_000 });
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Erin");
  });

  await test.step("an uploaded PDF becomes ready and gets an overview", async () => {
    await page.goto("/documents");
    await page.locator("input[type=file]").first().setInputFiles(`${FIXTURES}policy-v1.pdf`);
    const card = page.getByLabel("Your documents");
    await expect(card.getByText("Ready", { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    await page.getByRole("button", { name: /^Open details for/ }).first().click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText(/^Summary (written by|taken from)/)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
  });

  await test.step("an answer names its source and the source can be opened", async () => {
    await page.goto("/chat");
    const conversation = await ask(page, "What is the daily meal per diem when travelling?");
    await expect(conversation).toContainText("$75");
    const source = page.getByRole("button", { name: /^Source 1:/ }).first();
    await expect(source).toBeVisible();
    await source.click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toContainText(/Travel & Expense Policy/i);
    await expect(drawer.getByRole("link", { name: /Open original/i })).toBeVisible();
    // One press closes it, however quickly the chip was clicked (its hover preview must not linger).
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
  });

  await test.step("a question the documents cannot answer is not guessed", async () => {
    const conversation = await ask(page, "What is the company's stock option vesting schedule?");
    await expect(conversation.getByText(/^(Not in your documents|Passages only)$/).last()).toBeVisible();
  });

  await test.step("a newer file replaces the old version", async () => {
    await page.goto("/documents");
    await page.locator("input[type=file]").first().setInputFiles(`${FIXTURES}policy-v2.pdf`);
    const choice = page.getByRole("dialog");
    await expect(choice).toContainText("Is this a new version of");
    await choice.getByRole("button", { name: "New version", exact: true }).click();
    await expect(page.getByLabel("Your documents").getByText("v2", { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    await expect(page.getByLabel("Your documents").getByText("Ready", { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
  });

  await test.step("answers now come from the new version only", async () => {
    await page.goto("/chat");
    const conversation = await ask(page, "What is the daily meal per diem when travelling?");
    await expect(conversation).toContainText("$90");
    await expect(conversation).not.toContainText("$75");
  });

  await test.step("search settings are saved per user", async () => {
    await page.goto("/settings");
    const section = page.getByRole("button", { name: /Advanced: search settings/ });
    await expect(section).toContainText("Default");
    await section.click();
    const form = page.getByRole("form", { name: "Search settings" });
    // Keyboard only: Home moves a slider to its smallest value.
    const size = form.getByLabel(/^Passage size/);
    await size.focus();
    await size.press("Home");
    await expect(size).toHaveValue("150");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Search settings saved.")).toBeVisible();
    await expect(section).toContainText("Custom");
    // Saved on the server, not just on this screen.
    await page.reload();
    await expect(page.getByRole("button", { name: /Advanced: search settings/ })).toContainText("Custom");
  });

  await test.step("a document can be split again with the new settings, without uploading it", async () => {
    await page.goto("/documents");
    await page.getByRole("button", { name: /^Open details for/ }).first().click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toContainText("Split into passages of about 380 tokens with 50 overlap");
    await expect(drawer).toContainText("now 150 tokens with 50 overlap");
    await drawer.getByRole("button", { name: "Split again with your settings" }).click();
    await expect(page.getByText(/^Splitting .+ again$/)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    const list = page.getByLabel("Your documents");
    await expect(list.getByText("v3", { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    await expect(list.getByText("Ready", { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    await page.getByRole("button", { name: /^Open details for/ }).first().click();
    await expect(drawer).toContainText("Split into passages of about 150 tokens with 50 overlap");
    await expect(drawer.getByRole("button", { name: "Split again with your settings" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
  });

  await test.step("the re-split document still answers, with its source", async () => {
    await page.goto("/chat");
    const conversation = await ask(page, "What is the daily meal per diem when travelling?");
    await expect(conversation).toContainText("$90");
    await expect(conversation).not.toContainText("$75");
    await expect(page.getByRole("button", { name: /^Source 1:/ }).first()).toBeVisible();
  });

  await test.step("deleting the document removes the answers that used it", async () => {
    await page.goto("/documents");
    await page.getByRole("button", { name: /^Open details for/ }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("button", { name: "Delete document" }).click();
    await expect(page.getByRole("button", { name: /^Open details for/ })).toHaveCount(0);

    // The newest chat is the one that used the deleted document.
    await page.getByLabel("Main").getByRole("link").first().waitFor();
    await page.goto("/chat");
    const chats = page.locator('a[href^="/chat/"]');
    await expect(chats.first()).toBeVisible();
    await chats.first().click();
    await expect(page.getByLabel("Conversation")).toContainText("This answer was removed because a document it used was deleted.");
    await expect(page.getByLabel("Conversation")).not.toContainText("$90");
  });

  await test.step("signing out closes the app", async () => {
    await page.getByRole("button", { name: new RegExp(account.name) }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/(login)?$/, { timeout: 15_000 });
    await page.goto("/documents");
    await expect(page).toHaveURL(/\/login/);
  });

  await test.step("deleting the account removes it for good", async () => {
    await logIn(page);
    await expect(page).toHaveURL(/\/chat/, { timeout: 30_000 });
    await page.goto("/settings");
    // The search settings belong to the account and are still there after signing in again.
    await expect(page.getByRole("button", { name: /Advanced: search settings/ })).toContainText("Custom");
    await page.getByRole("button", { name: "Delete my account" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("DELETE").fill("DELETE");
    await dialog.getByRole("button", { name: "Delete everything" }).click();
    await expect(page.getByText("Your account was deleted")).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/$/);

    await logIn(page);
    await expect(page.getByText("Email or password is incorrect. Check them and try again.")).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
  });
});
