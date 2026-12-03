import { describe, expect, test } from "bun:test";
import { combinedConfidence, confidenceLevel, confidenceScore, freshness, groundFact, researchDigest, significantTokens, verificationDecision } from "./verify";
import type { ResearchSource } from "./types";

const sources: ResearchSource[] = [
  { id: 1, kind: "first_party", label: "AgentSDR person", excerpt: "Jane Doe, VP Operations at Acme Logistics", retrievedAt: "2026-12-01T00:00:00Z" },
  { id: 2, kind: "external", label: "Acme Logistics newsroom", url: "https://acme.example/news",
    excerpt: "Acme Logistics opened a second warehouse in Rotterdam in October 2026 and is hiring 40 drivers.", retrievedAt: "2026-12-01T00:00:00Z" },
];
const now = new Date("2026-12-03T00:00:00Z");

describe("significantTokens", () => {
  test("keeps numbers, names and long words; drops filler", () => {
    expect(significantTokens("The company opened 2 warehouses in Rotterdam")).toEqual(["company", "opened", "2", "warehouses", "rotterdam"]);
  });
});

describe("groundFact", () => {
  test("a claim its external source states is grounded", () => {
    expect(groundFact({ text: "Acme Logistics opened a second warehouse in Rotterdam", sources: [2] }, sources)).toBe(true);
  });
  test("a claim the source does not state is not", () => {
    expect(groundFact({ text: "Acme Logistics is migrating its billing platform to Salesforce", sources: [2] }, sources)).toBe(false);
  });
  test("first-party sources alone never ground a fact", () => {
    expect(groundFact({ text: "Jane Doe leads Operations at Acme Logistics", sources: [1] }, sources)).toBe(false);
  });
  test("an unknown source ID fails the fact", () => {
    expect(groundFact({ text: "Acme Logistics opened a warehouse in Rotterdam", sources: [2, 9] }, sources)).toBe(false);
  });
});

describe("freshness and confidence", () => {
  test("ages after 30 days and expires after 90", () => {
    expect(freshness(new Date("2026-11-20T00:00:00Z"), now)).toBe("fresh");
    expect(freshness(new Date("2026-10-01T00:00:00Z"), now)).toBe("ageing");
    expect(freshness(new Date("2026-08-01T00:00:00Z"), now)).toBe("expired");
  });
  test("score rewards external sources, grounded facts, freshness and a verified email", () => {
    const strong = confidenceScore({ externalSources: 3, facts: 4, groundedFacts: 4, researchedAt: now, verifiedEmail: true, now });
    expect(strong).toBe(100);
    expect(confidenceLevel(strong)).toBe("High");
    const thin = confidenceScore({ externalSources: 1, facts: 4, groundedFacts: 1, researchedAt: now, verifiedEmail: false, now });
    expect(confidenceLevel(thin)).toBe("Low");
  });
  test("fewer than three grounded facts cannot earn the full fact score", () => {
    expect(confidenceScore({ externalSources: 2, facts: 1, groundedFacts: 1, researchedAt: now, verifiedEmail: false, now })).toBe(60);
  });
  test("stored confidence never exceeds the model's own rating or the score", () => {
    expect(combinedConfidence("High", 50)).toBe("Medium");
    expect(combinedConfidence("Low", 95)).toBe("Low");
    expect(combinedConfidence("High", 80)).toBe("High");
  });
});

describe("verificationDecision", () => {
  const strong = { status: "complete" as const, confidence: "High" as const, externalSources: 2, groundedFacts: 3, freshness: "fresh" as const };
  test("strong, fresh, grounded research is verified automatically", () => {
    expect(verificationDecision(strong)).toEqual({ verification: "verified", notes: [] });
  });
  test("each shortfall sends it to review with a reason", () => {
    for (const change of [{ status: "partial" as const }, { confidence: "Medium" as const }, { externalSources: 1 }, { groundedFacts: 2 }, { freshness: "expired" as const }]) {
      const result = verificationDecision({ ...strong, ...change });
      expect(result.verification).toBe("needs_review");
      expect(result.notes).toHaveLength(1);
    }
  });
});

test("the digest changes with any fact", () => {
  const a = researchDigest("person:1", null, [{ id: "f1", text: "A", sources: [2], grounded: true }], sources);
  const b = researchDigest("person:1", null, [{ id: "f1", text: "B", sources: [2], grounded: true }], sources);
  expect(a).not.toBe(b);
});
