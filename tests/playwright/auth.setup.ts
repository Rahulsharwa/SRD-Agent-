/**
 * Signs the QA user in once per organization and saves the browser state.
 * The login comes from tests/playwright/.env.qa (gitignored), never from code.
 */
import { expect, test as setup } from "@playwright/test";
import { DEMO_STATE, ORG_STATE } from "../../playwright.config";

async function signInTo(request: import("@playwright/test").APIRequestContext, pick: (orgs: Array<{ id: string; name: string }>) => string | undefined, path: string) {
  const email = process.env.QA_EMAIL;
  const password = process.env.QA_PASSWORD;
  if (!email || !password) throw new Error("Set QA_EMAIL and QA_PASSWORD (tests/playwright/.env.qa)");
  const signIn = await request.post("/api/auth/sign-in/email", { data: { email, password } });
  expect(signIn.ok(), `sign-in ${signIn.status()}`).toBeTruthy();
  const orgs = (await (await request.get("/api/auth/organization/list")).json()) as Array<{ id: string; name: string }>;
  const organizationId = pick(orgs);
  if (!organizationId) throw new Error(`organization not found among ${orgs.map((o) => o.name).join(", ")}`);
  const active = await request.post("/api/auth/organization/set-active", { data: { organizationId } });
  expect(active.ok(), `set-active ${active.status()}`).toBeTruthy();
  await request.storageState({ path });
}

setup("sign in to the QA organization", async ({ playwright, baseURL }) => {
  const request = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { origin: baseURL! } });
  await signInTo(request, (orgs) => orgs.find((o) => o.id === process.env.QA_ORG_ID)?.id, ORG_STATE);
  await request.dispose();
});

setup("sign in to the demo organization", async ({ playwright, baseURL }) => {
  const request = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { origin: baseURL! } });
  await signInTo(request, (orgs) => orgs.find((o) => o.id !== process.env.QA_ORG_ID)?.id, DEMO_STATE);
  await request.dispose();
});
