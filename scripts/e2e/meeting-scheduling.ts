import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizations } from "@/lib/auth/schema";
import { people } from "@/lib/leads/schema";
import { ensureCrmDefaults } from "@/lib/crm/defaults";
import { getOrCreateCrmRecordForInbound } from "@/lib/crm/records";
import { outreachLeads } from "@/lib/outreach/schema";
import { createCampaign } from "@/lib/outreach/campaigns";
import { saveProvider } from "@/lib/v2/provider-config";
import { runInOrganization } from "@/lib/tenancy/scope";
import { schedulingSettings, saveSchedulingSettings } from "@/lib/scheduling/settings";
import { cancelMeeting, confirmMeeting, getProposal, listMeetings, proposeMeeting } from "@/lib/scheduling/gateway";
import { POST as calendlyWebhook } from "@/app/api/webhooks/calendly/route";

const url = new URL(process.env.DATABASE_URL ?? "");
if (url.hostname !== "127.0.0.1" || !/^\/agentsdr_scheduling_qa_\d+$/.test(url.pathname)) {
  throw new Error("Use an isolated local agentsdr_scheduling_qa_<pid> database.");
}

const eventType = "https://api.calendly.com/event_types/fixture";
const event = "https://api.calendly.com/scheduled_events/fixture";
const invitee = event + "/invitees/fixture";
const start = new Date(Date.now() + 86400000).toISOString();
const end = new Date(Date.parse(start) + 1800000).toISOString();
let writes = 0;
let limit = false;
let baserowHistory: { status: string }[] = [];
let inviteeBody: Record<string, unknown>;
// The fixture Baserow is "local"; the server allows localhost only when it is named.
process.env.BASEROW_LOCAL_ORIGIN ??= "http://localhost:8080";
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === "http://localhost:8080") {
    assert.equal(new Headers(init?.headers).get("authorization"), "Token fixture-baserow");
    switch (url.pathname) {
      case "/api/database/fields/table/99/":
        return Response.json([{ id: 10, name: "Email", type: "text" }, { id: 11, name: "Meeting history", type: "long_text" }]);
      case "/api/database/rows/table/99/":
        assert.equal(url.searchParams.get("filter__field_10__equal"), "contact@example.test");
        return Response.json({ count: 1, next: null, results: [{ id: 71, Email: "contact@example.test" }] });
      case "/api/database/rows/table/99/71/":
        assert.equal(init?.method, "PATCH");
        baserowHistory = JSON.parse(JSON.parse(String(init?.body))["Meeting history"]);
        return Response.json({ id: 71 });
      default:
        throw new Error("Unexpected Baserow fixture request");
    }
  }
  assert.equal(url.hostname, "api.calendly.com");
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-token");
  switch (url.pathname) {
    case "/users/me": return Response.json({ resource: { uri: "https://api.calendly.com/users/fixture", current_organization: "https://api.calendly.com/organizations/fixture", name: "Fixture" } });
    case "/event_types": return Response.json({ collection: [{ uri: eventType, active: true, duration: 30, name: "Fixture",
      scheduling_url: "https://calendly.com/fixture/intro" }], pagination: {} });
    case "/event_type_available_times": return limit ? new Response(null, { status: 429 }) : Response.json({ collection: [{ status: "available", start_time: start }] });
    case "/invitees":
      writes += 1;
      inviteeBody = JSON.parse(String(init?.body));
      assert.equal(inviteeBody.start_time, start);
      assert.equal(inviteeBody.event_type, eventType);
      return Response.json({ resource: { uri: invitee, event, email: "contact@example.test", status: "active", reschedule_url: "https://calendly.com/reschedulings/fixture" } }, { status: 201 });
    case "/scheduled_events/fixture": return Response.json({ resource: { uri: event, event_type: eventType, status: "active",
      start_time: start, end_time: end, location: { join_url: "https://zoom.us/j/123" } } });
    case "/scheduled_events/fixture/invitees/fixture": return Response.json({ resource: { uri: invitee, event, email: "contact@example.test",
      status: "active", cancel_url: "https://calendly.com/cancellations/fixture" } });
    default: throw new Error("Unexpected fixture request");
  }
}, { preconnect: originalFetch.preconnect });

try {
  const [org, other] = await db.insert(organizations).values([{ name: "Scheduling fixture", slug: "scheduling-fixture" },
    { name: "Other workspace", slug: "scheduling-other" }]).returning();
  const recordId = await runInOrganization(org.id, async () => {
    await ensureCrmDefaults();
    const [person] = await db.insert(people).values({ organizationId: org.id, email: "contact@example.test", fullName: "Fixture", source: "fixture" }).returning();
    const { record } = await db.transaction((tx) => getOrCreateCrmRecordForInbound(tx, { personId: person.id, cause: "first_inbound_reply" }));
    const campaign = await createCampaign({ name: "Fixture" });
    const [enrollment] = await db.insert(outreachLeads).values({ personId: person.id, campaignId: campaign.id,
      sequenceStatus: "in_follow_up", nextSendAt: new Date() }).returning();
    await saveProvider("baserow", { secret: "fixture-baserow", values: {
      origin: "http://localhost:8080", workspace: "", databaseId: "1", tableId: "99",
    } });
    const config = await saveSchedulingSettings({ mode: "independent", outbound: "emailit", inbound: "emailit", crm: "baserow",
      conferencing: "zoom", eventType, googleHost: "", gmailInbound: "", bookingMode: "manual", duration: 30,
      calendlyAction: "connect", token: "fixture-token" });
    assert.equal(config.provider, "calendly");
    const request = { recordId: record.id, enrollmentId: enrollment.id, start, end, timezone: "UTC" };
    const availability = await proposeMeeting(request);
    const proposal = availability.proposal;
    assert.ok(proposal);
    assert.equal(proposal.slots[0].start, start);
    assert.equal(writes, 0);
    await assert.rejects(confirmMeeting(proposal.id, end, "fixture-operator"), /upcoming proposed slot/);
    assert.equal(writes, 0);
    await Promise.allSettled([confirmMeeting(proposal.id, start, "fixture-operator"), confirmMeeting(proposal.id, start, "fixture-operator")]);
    assert.equal(writes, 1);
    assert.equal((await getProposal(record.id))?.status, "booked");
    assert.equal((await listMeetings())[0].joinUrl, "https://zoom.us/j/123");
    assert.equal(baserowHistory[0]?.status, "booked");
    assert.equal((await db.select().from(outreachLeads).where(eq(outreachLeads.id, enrollment.id)))[0].sequenceStatus, "sequence_completed");
    assert.equal((await cancelMeeting(proposal.id))?.cancelUrl, "https://calendly.com/cancellations/fixture");

    const forged = await calendlyWebhook(new Request(`https://fixture.test/api/webhooks/calendly?org=${org.id}`, { method: "POST", body: "{}" }));
    assert.equal(forged.status, 401);
    const { credentials } = await schedulingSettings();
    const signedDelivery = (kind: string) => {
      const body = JSON.stringify({ event: kind, payload: { uri: invitee, event, email: "contact@example.test",
        status: kind === "invitee.created" ? "active" : "canceled", tracking: { utm_content: proposal.id } } });
      const time = Math.floor(Date.now() / 1000);
      const signature = createHmac("sha256", credentials.signingKey).update(`${time}.${body}`).digest("hex");
      return calendlyWebhook(new Request(`https://fixture.test/api/webhooks/calendly?org=${org.id}`, {
        method: "POST", body, headers: { "Calendly-Webhook-Signature": `t=${time},v1=${signature}` },
      }));
    };
    assert.equal((await signedDelivery("invitee.created")).status, 204);
    assert.equal((await listMeetings()).length, 1);
    assert.equal((await signedDelivery("invitee.canceled")).status, 204);
    assert.equal((await signedDelivery("invitee.canceled")).status, 204);
    assert.equal((await listMeetings())[0].status, "cancelled");
    assert.equal(baserowHistory[0]?.status, "cancelled");
    const second = await db.insert(people).values({ organizationId: org.id, email: "other@example.test", source: "fixture" }).returning();
    const { record: secondRecord } = await db.transaction((tx) => getOrCreateCrmRecordForInbound(tx, { personId: second[0].id, cause: "first_inbound_reply" }));
    limit = true;
    const fallback = await proposeMeeting({ ...request, recordId: secondRecord.id, enrollmentId: undefined });
    assert.equal(fallback.proposal?.status, "link");
    assert.match(fallback.bookingUrl ?? "", /^https:\/\/calendly.com\/fixture\/intro\?utm_content=/);
    assert.equal(writes, 1);
    return record.id;
  });
  await runInOrganization(other.id, async () => {
    assert.equal(await getProposal(recordId), null);
    assert.deepEqual(await listMeetings(), []);
  });
  console.log("Scheduling end-to-end passed: independent Calendly, confirmed slot, concurrent retries, Zoom URL, campaign completion, Baserow sync, cancellation link, duplicate and forged webhooks, rate limit fallback, workspace isolation.");
} finally {
  globalThis.fetch = originalFetch;
  process.exitCode = process.exitCode ?? 0;
}
