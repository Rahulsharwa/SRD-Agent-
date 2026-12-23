/** Signed-out pages load; signed-in pages send you to sign-in. */
import { PUBLIC_PAGES } from "./routes";
import { expect, expectCleanPage, open, test } from "./fixtures";

for (const path of PUBLIC_PAGES) {
  test(`public ${path}`, async ({ page, problems }) => {
    const res = await open(page, path);
    expect(res?.status()).toBeLessThan(400);
    await expectCleanPage(page, problems, /\/api\/auth\/get-session/);
  });
}

test("a signed-in page redirects to sign-in", async ({ page }) => {
  await page.goto("/outreach/campaigns");
  await expect(page).toHaveURL(/\/sign-in\?from=/);
});
