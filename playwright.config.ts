/**
 * Browser QA for AgentSDR (tests/playwright/README.md): every page, signed in
 * as a generated test user, on a disposable database with outbound test mode
 * forced on and no background workers, so nothing is ever sent.
 *
 *   bun run qa            # against BASE_URL (default http://localhost:3000)
 *
 * Uses the installed Google Chrome (channel "chrome"): no browser download.
 */
import { existsSync, readFileSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

// The local QA login and database (gitignored), when present.
const qaEnv = "tests/playwright/.env.qa";
if (existsSync(qaEnv)) {
  for (const line of readFileSync(qaEnv, "utf8").split("\n")) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2];
  }
}

export const ORG_STATE = "tests/playwright/.auth/org.json";
export const DEMO_STATE = "tests/playwright/.auth/demo.json";

export default defineConfig({
  testDir: "tests/playwright",
  outputDir: "test-results",
  fullyParallel: true,
  workers: Number(process.env.QA_WORKERS ?? 4),
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["./tests/playwright/findings-reporter.ts"]],
  use: {
    baseURL: process.env.BASE_URL ?? "http://localhost:3000",
    channel: "chrome",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts/ },
    // The organization from your own data (the IMTEX campaign lives here).
    { name: "org", testMatch: /\.spec\.ts/, testIgnore: /public\.spec\.ts/, dependencies: ["setup"], use: { ...devices["Desktop Chrome"], channel: "chrome", storageState: ORG_STATE } },
    // The fictional Northwind organization: every area filled with data.
    { name: "demo", testMatch: /smoke\.spec\.ts|responsive\.spec\.ts/, dependencies: ["setup"], use: { ...devices["Desktop Chrome"], channel: "chrome", storageState: DEMO_STATE } },
    // Signed out: the public pages.
    { name: "public", testMatch: /public\.spec\.ts/, use: { ...devices["Desktop Chrome"], channel: "chrome" } },
  ],
});
