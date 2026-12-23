import { expect, test } from "bun:test";
import { shownError } from "./errors";

test("stored database text is never shown", () => {
  expect(shownError('Failed query: select "organization_id", "id" from "outreach_email_drafts" where …')).not.toContain("select");
  expect(shownError('update "outreach_leads" set "x" = $1')).toBe("Something went wrong on the server. It will be tried again.");
  expect(shownError("Research is held for review (research_needed: NO_COMPANY).")).toBe("Research is held for review (research_needed: NO_COMPANY).");
  expect(shownError("Select at most 5000 leads from the list.")).toBe("Select at most 5000 leads from the list.");
  expect(shownError(null)).toBeNull();
});
