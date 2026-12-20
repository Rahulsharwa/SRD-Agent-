import { describe, expect, test } from "bun:test";
import {
  canonicalLocal, canonicalRemote, contactStatusLabel, emailChecksText, emailStatusLabel, experienceText, icpFitLabel, inboundDecision, keywordLabel,
  leadSourceLabel, outboundChanges, sameValue, statusLabel, valuesHash,
} from "./values";

describe("canonical values", () => {
  test("text, email, number, boolean", () => {
    expect(canonicalLocal({ kind: "text" }, "  Ada ")).toBe("Ada");
    expect(canonicalLocal({ kind: "text" }, "")).toBeNull();
    expect(canonicalLocal({ kind: "text" }, undefined)).toBeUndefined();
    expect(canonicalRemote({ kind: "email" }, "Ada@Example.COM ")).toBe("ada@example.com");
    expect(canonicalRemote({ kind: "number" }, "12")).toBe(12);
    expect(canonicalRemote({ kind: "boolean" }, null)).toBe(false);
  });
  test("selects and links", () => {
    expect(canonicalRemote({ kind: "single_select" }, { id: 3, value: "Active" })).toBe("Active");
    expect(canonicalRemote({ kind: "multiple_select" }, [{ value: "b" }, { value: "a" }])).toEqual(["a", "b"]);
    expect(canonicalRemote({ kind: "link" }, [{ id: 2 }, { id: 1 }], (id) => (id === 1 ? "company-1" : null))).toEqual(["company-1", "row:2"]);
    expect(canonicalLocal({ kind: "link" }, "company-1")).toEqual(["company-1"]);
  });
  test("dates compare as ISO", () => {
    expect(canonicalLocal({ kind: "datetime" }, new Date("2026-12-01T10:00:00Z"))).toBe("2026-12-01T10:00:00.000Z");
    expect(canonicalRemote({ kind: "date" }, "2026-12-01")).toBe("2026-12-01");
  });
  test("hash ignores key order", () => {
    expect(valuesHash({ a: 1, b: "x" })).toBe(valuesHash({ b: "x", a: 1 }));
    expect(sameValue(null, undefined)).toBe(true);
  });
});

describe("inboundDecision (plan §5)", () => {
  const field = (owner: "agentsdr" | "baserow" | "both", base: string | null, local: string | null | undefined, remote: string | null) =>
    ({ name: "F", owner, base, local, remote });
  test("unchanged in Baserow: nothing", () => expect(inboundDecision(field("both", "a", "b", "a"), true).action).toBe("none"));
  test("only Baserow changed: take it", () => expect(inboundDecision(field("both", "a", "a", "b"), false)).toEqual({ field: "F", action: "apply", value: "b", rule: "remote_only" }));
  test("both changed to the same value: nothing", () => expect(inboundDecision(field("both", "a", "b", "b"), true).action).toBe("none"));
  test("an AgentSDR-owned field is put back", () => expect(inboundDecision(field("agentsdr", "a", "a", "b"), true)).toEqual({ field: "F", action: "keep", rule: "owner_agentsdr" }));
  test("a Baserow-owned field takes Baserow's value", () => expect(inboundDecision(field("baserow", "a", "c", "b"), false).action).toBe("apply"));
  test("both-owned: the later change wins", () => {
    expect(inboundDecision(field("both", "a", "c", "b"), true)).toEqual({ field: "F", action: "apply", value: "b", rule: "later_wins" });
    expect(inboundDecision(field("both", "a", "c", "b"), false)).toEqual({ field: "F", action: "keep", rule: "later_wins" });
  });
  test("a field AgentSDR does not manage is kept", () => expect(inboundDecision(field("both", "a", undefined, "b"), true).action).toBe("keep"));
});

describe("outboundChanges", () => {
  const fields = [{ name: "A" }, { name: "B" }, { name: "C" }];
  test("writes only what differs, never unmanaged fields", () => {
    expect(outboundChanges(fields, { A: "x", B: "y", C: undefined }, { A: "x", B: "z", C: "q" })).toEqual({ B: "y" });
  });
  test("nothing differs: nothing to write (no echo)", () => {
    expect(outboundChanges(fields, { A: "x" }, { A: "x", B: null, C: null })).toEqual({});
  });
  test("a new row or a repair writes every managed field", () => {
    expect(outboundChanges(fields, { A: "x", B: null }, null)).toEqual({ A: "x", B: null });
    expect(outboundChanges(fields, { A: "x" }, { A: "x" }, true)).toEqual({ A: "x" });
  });
});

describe("leadSourceLabel", () => {
  test("names each person source with a Lead Source option", () => {
    expect(leadSourceLabel("lead_discovery")).toBe("Lead Discovery");
    expect(leadSourceLabel("manual-people-import")).toBe("Manual");
    expect(leadSourceLabel("file")).toBe("CSV import");
    expect(leadSourceLabel("baserow")).toBe("Baserow table");
    expect(leadSourceLabel("api")).toBe("API");
    expect(leadSourceLabel(null)).toBe("Manual");
  });
});

describe("Lead Discovery labels", () => {
  test("statusLabel turns a status key into its option text", () => {
    expect(statusLabel("not_started")).toBe("Not started");
    expect(statusLabel("done")).toBe("Done");
    expect(statusLabel(null)).toBeNull();
  });
  test("contactStatusLabel and emailStatusLabel", () => {
    expect(contactStatusLabel("email_only")).toBe("Email only");
    expect(contactStatusLabel("other")).toBeNull();
    expect(emailStatusLabel("valid")).toBe("Valid");
    expect(emailStatusLabel("role_based")).toBe("Valid");
    expect(emailStatusLabel("invalid")).toBe("Invalid");
    expect(emailStatusLabel("catch_all")).toBe("Risky");
    expect(emailStatusLabel("weird")).toBe("Unknown");
    expect(emailStatusLabel("")).toBeNull();
  });
  test("keywordLabel joins industry, position, country and filters", () => {
    expect(keywordLabel({ industry: "GCCs", position: "Head of L&D", countryCode: "IN" })).toBe("GCCs · Head of L&D · IN");
    expect(keywordLabel({ industry: "SaaS", position: "CTO", countryCode: "US", filters: { seniority: "C-level", location: undefined } }))
      .toBe("SaaS · CTO · US · seniority: C-level");
    expect(keywordLabel(null)).toBeNull();
  });
  test("emailChecksText and experienceText write one line each", () => {
    expect(emailChecksText([{ email: "a@x.com", status: "valid", subStatus: "", checkedAt: "2026-12-21" }, { email: "b@x.com", status: "invalid", subStatus: "mailbox_not_found" }]))
      .toBe("a@x.com: valid at 2026-12-21\nb@x.com: invalid (mailbox_not_found)");
    expect(emailChecksText([])).toBeNull();
    expect(experienceText([{ title: "CTO", company: "Acme", started: "2020", current: true }, { title: "Lead", company: "Beta", started: "2017", ended: "2020" }]))
      .toBe("CTO at Acme (2020 – now)\nLead at Beta (2017 – 2020)");
    expect(experienceText(null)).toBeNull();
  });
  test("icpFitLabel maps the report's rating to the Leads options", () => {
    expect(icpFitLabel("High")).toBe("Strong");
    expect(icpFitLabel("Low")).toBe("Weak");
    expect(icpFitLabel(undefined)).toBeNull();
  });
});
