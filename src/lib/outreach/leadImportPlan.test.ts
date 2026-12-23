import { expect, test } from "bun:test";
import { planEmailCampaignImport } from "./leadImportPlan";

const row = (email: string) => ({ email, firstName: null, lastName: null, company: null, domain: null, title: null, linkedinUrl: null, companyLinkedinUrl: null, customFields: {} });

test("a person open in a V2 campaign of another type is refused with the reason", () => {
  const plan = planEmailCampaignImport([row("a@x.com"), row("b@x.com")] as never, new Set(), new Set(), 2,
    new Map([["b@x.com", "Already in the Event Outreach campaign \"IMTEX\"; finish or stop that sequence first."]]));
  expect(plan.imported).toBe(1);
  expect(plan.failed).toEqual([{ row: 3, email: "b@x.com", error: "Already in the Event Outreach campaign \"IMTEX\"; finish or stop that sequence first." }]);
  expect(plan.workItems.map((item) => item.row.email)).toEqual(["a@x.com"]);
});

test("without blocked emails the plan is unchanged", () => {
  const plan = planEmailCampaignImport([row("a@x.com"), row("a@x.com")] as never, new Set(), new Set());
  expect({ imported: plan.imported, duplicate: plan.skippedDuplicate, failed: plan.failed.length }).toEqual({ imported: 1, duplicate: 1, failed: 0 });
});
