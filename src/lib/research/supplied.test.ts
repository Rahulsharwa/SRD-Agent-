import { describe, expect, test } from "bun:test";
import { SEQUENCE_SYSTEM_PROMPT } from "@/lib/agent-prompts/v2/agent-05/prompt";
import { PROMPTS } from "@/lib/prompts/registry";
import { isSuppliedContext, SUPPLIED_CONTEXT_NOTE, suppliedContextReport } from "./supplied";

const record = { name: "Saurabh Gupta", title: "Head of Transformation", company: "Sulzer", companyDomain: "sulzer.com" };

describe("R01: zero outside results still gives a usable report", () => {
  const report = suppliedContextReport(record, "Apify returned no results.");
  test("it summarises only the supplied context and names the role-based angle", () => {
    expect(report.summary).toContain("Saurabh Gupta, Head of Transformation at Sulzer");
    expect(report.summary).toContain(SUPPLIED_CONTEXT_NOTE);
    expect(report.emailAngle).toMatch(/^Role-based/);
    expect(report.salesIntelligence).toContain("Head of Transformation at Sulzer");
  });
  test("its only source is the supplied record and the failure is kept as a gap", () => {
    expect(report.citedSources).toEqual([1]);
    expect(report.gaps).toEqual(["Apify returned no results."]);
  });
  test("it is recognised as the fallback, so real research can replace it", () => {
    expect(isSuppliedContext([SUPPLIED_CONTEXT_NOTE, "Enrichment warning: x"])).toBe(true);
    expect(isSuppliedContext(["Research is partial: some sources could not be read."])).toBe(false);
  });
});

describe("R04: fit is not intent", () => {
  const report = suppliedContextReport(record, "SignalHire timed out.");
  test("temperature and intent stay Unknown, with no buying-signal quote", () => {
    expect(report.temperature.value).toBe("Unknown");
    expect(report.intent.value).toBe("Unknown");
    expect(report.buyingSignalQuote).toBe("");
    expect(report.confidence).toBe("Low");
  });
  test("nothing beyond the supplied record is claimed", () => {
    const text = [report.summary, report.companyResearch, report.contactResearch].join(" ");
    expect(text).not.toMatch(/recently|announced|hiring|expanding|launched|raised/i);
  });
  test("a contact with only a company still reads naturally", () => {
    expect(suppliedContextReport({ name: "Ana", title: "", company: "Acme", companyDomain: "" }, "").salesIntelligence).toContain("someone at Acme");
  });
});

describe("the writers hold only for genuine blockers", () => {
  test("Agent 05 writes role- and account-based emails instead of holding on sparse research", () => {
    expect(SEQUENCE_SYSTEM_PROMPT).toContain("Sparse research is never a reason to hold.");
    expect(SEQUENCE_SYSTEM_PROMPT).not.toMatch(/too thin/i);
    expect(SEQUENCE_SYSTEM_PROMPT).toContain("an identity conflict, no reasonable approved offering");
  });
  test("the V2 task line and the research task say the same", () => {
    expect(PROMPTS["outreach/v2-task"].template).toContain("Sparse outside research is never by itself a reason to hold");
    expect(PROMPTS["research/lead-report"].template).toContain("still return a usable report");
  });
});
