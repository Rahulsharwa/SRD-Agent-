import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { V2Output, V2Record } from "./types";
import { buildV2Record, v2History, v2Signature, withoutUnsubscribeFooter, V2_REQUIRED_FOOTER, type V2RecordInput } from "./record";
import { checkEditedV2Text } from "./validate";
import { FIRST_TOUCH_CLOSURE, FIRST_TOUCH_OPENER } from "./format";
import { v2DraftStatus } from "./status";
import { defaultContext } from "./context";

const read = <T>(path: string) => JSON.parse(readFileSync(`src/lib/agent-prompts/v2/${path}`, "utf8")) as T;

const base = (): V2RecordInput => ({
  organizationId: "org-1", organizationName: "Northwind",
  campaign: { id: "camp-1", name: "Spring", status: "active", context: { ...defaultContext("corporate", "Asia/Kolkata"), primaryOffering: "Audits" },
    brief: { objective: "Book a call", audience: "", positioning: "", claims: "", instructions: "" } as never, approved: true, mode: "manual", revision: 3 },
  lead: { id: "lead-1", personId: "person-1" },
  person: { firstName: "Asha", lastName: "Rao", fullName: null, title: "Head of Ops", email: "asha@example.test" },
  company: { name: "Contoso", domain: "contoso.test" },
  profile: null, facts: [{ id: "fact-1", text: "Opened a plant" }, { id: "contact-email", text: "asha@example.test" }], factsVerified: true,
  emailVerified: true, senderVerified: true, mode: "live", now: new Date("2026-12-15T05:00:00Z"), stage: 0,
  dueAt: null, minGapSatisfied: true, pendingSend: false, history: [], research: null,
});

describe("the V2 input record", () => {
  test("is built from trusted rows, with ids never from the model", () => {
    const record = buildV2Record(base());
    expect(record.identity).toMatchObject({ workspace_id: "org-1", campaign_id: "camp-1", enrollment_id: "lead-1", person_id: "person-1", client_name: "Asha Rao" });
    expect(record.company_knowledge.required_footer).toBe(V2_REQUIRED_FOOTER);
    expect(record.company_knowledge.approved_signature).toBe("Team Northwind");
    expect(record.state).toMatchObject({ email_allowed: true, first_eligible: true, followup_eligible: false, sequence: 0, record_version: 3 });
    expect(record.inbound).toBeNull();
    expect(record.calendar).toBeNull();
  });

  test("a preview is never allowed to send, and only verified research is marked verified", () => {
    const record = buildV2Record({ ...base(), mode: "preview" });
    expect(record.context.mode).toBe("preview");
    expect(record.state.email_allowed).toBe(false);
    expect(record.state.first_eligible).toBe(false);
    expect(record.evidence.map((item) => item.verification)).toEqual(["verified", "supplied_unverified"]);
  });

  test("history is the plain text without the platform's unsubscribe line, by stage", () => {
    const body = `Hello\n\n${V2_REQUIRED_FOOTER}\n\n---\nDon't want to hear from us again? Unsubscribe: https://x.test/u?t=1`;
    expect(withoutUnsubscribeFooter(body)).toBe(`Hello\n\n${V2_REQUIRED_FOOTER}`);
    const history = v2History([
      { stepNumber: 2, subject: "Re: A", body: "b2", sentAt: new Date(2), providerId: null, messageId: "m2", threadId: "t" },
      { stepNumber: 1, subject: "A", body, sentAt: new Date(1), providerId: null, messageId: "m1", threadId: "t" },
    ]);
    expect(history.map((item) => item.stage)).toEqual([0, 1]);
    expect(history[0]!.body_text).toBe(`Hello\n\n${V2_REQUIRED_FOOTER}`);
  });

  test("the signature is the profile's own, else a team line with the site", () => {
    const profile = { company: { name: "Acme", website: "https://acme.test/", proof: "" }, sales: { valuePropositions: "", differentiation: "" },
      communication: { language: "English", tone: "", signature: "" }, services: [] };
    expect(v2Signature(profile, "Org")).toBe("Team Acme\nacme.test");
    expect(v2Signature({ ...profile, communication: { ...profile.communication, signature: "Ravi\nAcme" } }, "Org")).toBe("Ravi\nAcme");
  });
});

describe("a person's edit of a V2 email", () => {
  const record = read<V2Record>("agent-02/example-input.json");
  const output = read<V2Output>("agent-02/example-output.json");
  const draft = output.history_draft!;
  const knowledge = record.company_knowledge;

  test("the agent's own text, in the V3 format, passes", () => {
    // The package example predates the V3 opener and closure; a person's edit to them is the same email.
    const body = draft.Body_Text
      .replace("I know you're busy and receive a lot of messages, so this will only take 60 seconds to read.", FIRST_TOUCH_OPENER)
      .replace("I completely understand if you're too busy to respond. Even a one-line reply would be appreciated.", FIRST_TOUCH_CLOSURE);
    const result = checkEditedV2Text("v2FirstTouch", output, { subject: draft.Subject, body }, knowledge, record.person.first_name);
    expect(result).toEqual({ errors: [], staleExcerpts: ["10"] }); // technique 10 quoted the old opener
    expect(checkEditedV2Text("v2FirstTouch", output, { subject: draft.Subject, body: draft.Body_Text }, knowledge, record.person.first_name).errors.length).toBeGreaterThan(0);
  });

  test("removing the footer, the signature or the bullets is refused", () => {
    const noFooter = draft.Body_Text.replace(knowledge.required_footer!, "");
    expect(checkEditedV2Text("v2FirstTouch", output, { subject: draft.Subject, body: noFooter }, knowledge).errors.join(" ")).toContain("exactly once");
    const twice = `${draft.Body_Text}\n${knowledge.required_footer}`;
    expect(checkEditedV2Text("v2FirstTouch", output, { subject: draft.Subject, body: twice }, knowledge).errors.length).toBeGreaterThan(0);
    const noSignature = draft.Body_Text.replace(knowledge.approved_signature!, "Bye");
    expect(checkEditedV2Text("v2FirstTouch", output, { subject: draft.Subject, body: noSignature }, knowledge).errors).toContain("Keep the approved signature.");
    const noBullets = draft.Body_Text.replace(/^- /gm, "");
    expect(checkEditedV2Text("v2FirstTouch", output, { subject: draft.Subject, body: noBullets }, knowledge).errors.join(" ")).toContain("bullets");
  });

  test("subjects keep their stage's form and no unconfirmed booking is claimed", () => {
    expect(checkEditedV2Text("v2FirstTouch", output, { subject: `Re: ${draft.Subject}`, body: draft.Body_Text }, knowledge).errors).toContain("A first touch has no \"Re:\".");
    expect(checkEditedV2Text("v2FollowUp", output, { subject: draft.Subject, body: draft.Body_Text }, knowledge).errors).toContain("A follow-up subject keeps one \"Re:\".");
    const booked = draft.Body_Text.replace(knowledge.required_footer!, `Your meeting is booked for Tuesday.\n\n${knowledge.required_footer}`);
    expect(checkEditedV2Text("v2FirstTouch", output, { subject: draft.Subject, body: booked }, knowledge).errors.join(" ")).toContain("booking");
  });

  test("an excerpt the edit removed marks its technique stale", () => {
    const used = output.sales_intelligence!.techniques_used.find((use) => use.email_excerpt && draft.Body_Text.includes(use.email_excerpt))!;
    const body = draft.Body_Text.replace(used.email_excerpt!, used.email_excerpt!.toUpperCase() === used.email_excerpt ? `${used.email_excerpt}x` : used.email_excerpt!.toUpperCase());
    expect(checkEditedV2Text("v2FirstTouch", output, { subject: draft.Subject, body }, knowledge).staleExcerpts).toContain(used.technique_id);
  });
});

describe("where a validated V2 draft goes", () => {
  const queue = { action: "draft_initial", review_required: false, next_action: { action: "queue_for_validation" } } as never;
  test("a preview is never queued", () => {
    expect(v2DraftStatus("v2FirstTouch", queue, "preview", "automatic")).toBe("preview_only");
  });
  test("automatic mode sends an eligible draft; manual mode waits for approval as ready", () => {
    expect(v2DraftStatus("v2FirstTouch", queue, "live", "automatic")).toBe("ready");
    expect(v2DraftStatus("v2FirstTouch", queue, "live", "manual")).toBe("ready");
  });
  test("a model asking for review, or a next action other than queueing, keeps it on a person's desk", () => {
    expect(v2DraftStatus("v2FirstTouch", { ...(queue as object), review_required: true } as never, "live", "automatic")).toBe("needs_review");
    expect(v2DraftStatus("v2FirstTouch", { ...(queue as object), review_required: true } as never, "live", "manual")).toBe("needs_review");
    expect(v2DraftStatus("v2FirstTouch", { ...(queue as object), next_action: { action: "human_review" } } as never, "live", "automatic")).toBe("needs_review");
  });
  test("an unknown action is never sendable", () => {
    expect(v2DraftStatus("v2FirstTouch", { ...(queue as object), action: "send_now" } as never, "live", "automatic")).toBe("needs_review");
  });
});
