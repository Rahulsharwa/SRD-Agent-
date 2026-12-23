/**
 * An organization that sends only through Emailit (QA report A3) should not
 * be told to connect Google Workspace, nor offered Gmail mailboxes as its way to send.
 */
import { expect, open, test } from "./fixtures";


const PAGES = ["/settings/email-accounts", "/settings/email-rules", "/settings/email-providers", "/settings/integration-overview", "/outreach/campaigns/new", "/outreach/campaigns", "/outreach/inbox"];

for (const path of PAGES) {
  test(`A3: ${path} does not push Google Workspace`, async ({ page }) => {
    await open(page, path);
    const body = page.locator("body");
    await expect(body).not.toContainText(/Connect Google Workspace/);
    await expect(body).not.toContainText(/Defaults suit a warm Google Workspace mailbox/);
    await expect(body).not.toContainText(/Google Workspace mailboxes/);
  });
}
