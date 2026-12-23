/**
 * `page` that records what a tester would notice: console errors, uncaught
 * exceptions and failing /api/ calls. A test fails if any were seen, and each
 * one is attached so the findings reporter can list it.
 */
import { test as base, expect, type Page } from "@playwright/test";

// "Failed to load resource" carries no URL; our own API failures are caught by
// the response listener instead, and third-party images (favicons) are not app bugs.
const IGNORED_CONSOLE = /\[HMR\]|Fast Refresh|React DevTools|Failed to load resource/i;

export type Problem = { kind: "console" | "pageerror" | "api"; text: string };

export const test = base.extend<{ problems: Problem[] }>({
  // Each test acts as its own visitor: Better Auth allows 100 requests per 10 s
  // per address and path, which a worker loading a page a second (each makes
  // several session calls) exceeds although no person could.
  extraHTTPHeaders: async ({}, provide, testInfo) => {
    const n = [...testInfo.testId].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 65_536, 7);
    await provide({ "x-forwarded-for": `10.${testInfo.parallelIndex}.${n >> 8}.${n & 255}` });
  },
  problems: async ({ page }, provide, testInfo) => {
    const problems: Problem[] = [];
    watch(page, problems);
    await provide(problems);
    if (problems.length) {
      await testInfo.attach("problems", { body: JSON.stringify(problems, null, 2), contentType: "application/json" });
    }
  },
});

function watch(page: Page, problems: Problem[]) {
  page.on("console", (msg) => {
    if (msg.type() === "error" && !IGNORED_CONSOLE.test(msg.text())) problems.push({ kind: "console", text: msg.text().slice(0, 500) });
  });
  page.on("pageerror", (err) => problems.push({ kind: "pageerror", text: String(err.message).slice(0, 500) }));
  page.on("response", (res) => {
    const url = new URL(res.url());
    if (url.origin === new URL(page.url() || "http://x").origin && url.pathname.startsWith("/api/") && res.status() >= 400) problems.push({ kind: "api", text: `${res.status()} ${res.request().method()} ${url.pathname}` });
  });
}

/** Text a user should never see on a rendered page. */
export const BROKEN_TEXT = /\bundefined\b|\bNaN\b|Invalid Date|\[object Object\]/;

/** `allowApi` drops expected failures (e.g. a 409 "not connected") before the check. */
export async function expectCleanPage(page: Page, problems: Problem[], allowApi?: RegExp) {
  const seen = problems.filter((p) => !(allowApi && p.kind === "api" && allowApi.test(p.text)));
  const text = await page.locator("main, body").first().innerText();
  const broken = text.match(BROKEN_TEXT);
  expect(broken?.[0], "page shows broken text").toBeUndefined();
  expect(seen, "console errors, page errors or failing API calls").toEqual([]);
}

/** Load a page; pages that poll never go network-idle, so idle is waited for briefly. */
export async function open(page: Page, path: string) {
  const res = await page.goto(path, { waitUntil: "load" });
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
  return res;
}

export { expect };
