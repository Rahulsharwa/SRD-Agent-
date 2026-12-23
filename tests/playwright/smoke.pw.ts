/** Every page loads, shows no broken values and logs no errors. */
import { DETAIL_PAGES, PAGES } from "./routes";
import { expect, expectCleanPage, open, test } from "./fixtures";

// A page whose data needs setup first answers 409 and shows what to set up.
const EXPECTED_API: Record<string, RegExp> = { "/imported-leads": /^409 GET \/api\/imported-leads$/ };

for (const path of PAGES) {
  test(`loads ${path}`, async ({ page, problems }) => {
    const res = await open(page, path);
    expect(res?.status(), "HTTP status").toBeLessThan(400);
    expect(new URL(page.url()).pathname, "was not sent to sign-in").not.toMatch(/sign-in|login/);
    await expectCleanPage(page, problems, EXPECTED_API[path]);
  });
}

for (const [list, href] of DETAIL_PAGES) {
  test(`loads a detail page from ${list}`, async ({ page, problems }) => {
    await open(page, list);
    const hrefs = await page.locator("a[href]").evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));
    const target = hrefs.map((h) => h.split(/[?#]/)[0]).find((h) => href.test(h));
    test.skip(!target, `no item on ${list} in this organization`);
    problems.length = 0;
    const res = await open(page, target!);
    expect(res?.status()).toBeLessThan(400);
    await expectCleanPage(page, problems);
  });
}

test("an unknown page answers 404", async ({ page }) => {
  const res = await page.goto("/no-such-page-qa");
  expect(res?.status()).toBe(404);
});
