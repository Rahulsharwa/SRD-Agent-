/**
 * The IMTEX campaign in the builder (QA report Part A). Asserts what the page
 * says and which buttons are enabled; never clicks "Start sending" or
 * "Approve and start sending", and never generates (no AI spend) unless
 * QA_ALLOW_AI=1.
 */
import { BUILDER_STEPS, IMTEX } from "./routes";
import { expect, expectCleanPage, open, test } from "./fixtures";


const build = (step: string) => `/outreach/campaigns/${IMTEX}/build?step=${step}`;

async function stat(page: import("@playwright/test").Page, label: string) {
  const text = await page.locator("body").innerText();
  return new RegExp(`${label}\\n([^\\n]+)`).exec(text)?.[1]?.trim();
}

for (const step of BUILDER_STEPS) {
  test(`builder step ${step} loads clean`, async ({ page, problems }) => {
    await open(page, build(step));
    await expectCleanPage(page, problems);
    expect(await page.locator("body").innerText(), "R9: a name repeated as 'X · X'").not.toMatch(/(^|\n)([^\n·]{2,40}) · \2(\n|$)/);
  });
}

test.describe("Review & launch", () => {
  test.beforeEach(async ({ page }) => open(page, build("review")));

  test("R1: counts the emails in the sequence", async ({ page }) => {
    expect(Number(await stat(page, "Emails in the sequence"))).toBeGreaterThan(0);
  });

  test("R2: a missing duration says why", async ({ page }) => {
    expect(await stat(page, "Estimated duration")).not.toBe("—");
  });

  test("R4: shows the campaign's time zone, not a default", async ({ page }) => {
    const campaign = await (await page.request.get(`/api/outreach/campaigns/${IMTEX}`)).json();
    const tz = campaign.campaign?.intelligence?.context?.timezone ?? campaign.campaign?.timezone;
    test.skip(!tz, "campaign has no time zone");
    await expect(page.locator("body")).toContainText(tz);
  });

  test("R5: no negative counts", async ({ page }) => {
    expect(await stat(page, "Excluded: no recorded permission") ?? "").not.toMatch(/^[−-]/);
  });

  test("R6: the estimate is not zero while emails are still to write", async ({ page }) => {
    test.skip(Number(await stat(page, "In this campaign")) === 0, "no leads");
    expect(await stat(page, "Estimate to finish")).not.toMatch(/\$0\.000$/);
  });

  // R8 is intended: unsubscribe links need the public HTTPS address even in test mode
  // (scripts/e2e/emailit-launch.ts asserts it); the blocker must say how to fix it.
  test("R8: the public-URL blocker says what to set", async ({ page }) => {
    const blocker = page.getByText(/Unsubscribe links need/);
    test.skip(!(await blocker.count()), "a public HTTPS address is set");
    await expect(blocker).toContainText("BETTER_AUTH_URL");
  });
});

test.describe("Preview", () => {
  test.beforeEach(async ({ page }) => open(page, build("preview")));

  test("R3: an email with no date is a launch blocker", async ({ page }) => {
    test.skip(!(await page.getByText("no date yet").count()), "every email has a date");
    await open(page, build("review"));
    await expect(page.locator("body")).toContainText(/event date|occasion date|start date/i);
  });

  test("P3: a previewed lead shows its previewed emails", async ({ page }) => {
    test.skip(!(await page.getByText("Previewed", { exact: true }).count()), "no previewed lead");
    await page.getByText("Previewed", { exact: true }).first().click();
    await page.waitForLoadState("networkidle");
    const notPreviewed = await page.getByText("Not previewed.", { exact: true }).count();
    expect(notPreviewed, "every email says Not previewed").toBeLessThan(5);
  });

  test("R7: launch from Preview is blocked when Review is", async ({ page, context }) => {
    const review = await context.newPage();
    await open(review, build("review"));
    const blocked = await review.getByRole("button", { name: "Start sending" }).isDisabled();
    test.skip(!blocked, "campaign is ready to launch");
    await expect(page.getByRole("button", { name: "Approve and start sending" })).toBeDisabled();
  });

  test("P1: Preview this lead answers within 60 s", async ({ page }) => {
    test.skip(process.env.QA_ALLOW_AI !== "1", "spends AI tokens; set QA_ALLOW_AI=1");
    test.setTimeout(120_000);
    await page.getByRole("button", { name: "Preview this lead" }).click();
    await expect(page.getByText("Not previewed.", { exact: true })).toHaveCount(0, { timeout: 60_000 });
  });
});
