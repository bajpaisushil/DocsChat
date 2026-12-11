import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests run against a stack that is already up (`docker compose up`, or `npm run dev`).
 * Point them somewhere else with E2E_BASE_URL.
 */
export default defineConfig({
  testDir: "./e2e",
  // One journey that uploads, waits for ingestion and asks several questions. With a free-tier
  // model each answer may wait out a per-minute rate limit, so the budget is generous.
  timeout: 15 * 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: "./test-results",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
