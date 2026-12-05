import { describe, expect, test } from "bun:test";
import { countryCodeFor, keywordKey, keywordSpec } from "./keyword";
import { strategistOutput } from "./recommendation-schema";
import { strategistFixture } from "./strategist-fixtures";

describe("Discovery Strategist validation", () => {
  test("maps country aliases and rejects unknown or mismatched countries", () => {
    expect(countryCodeFor("  united states of america ")).toBe("US");
    expect(keywordSpec.parse({ industry: "Software", position: "Lead", countryCode: "India" }).countryCode).toBe("IN");
    expect(keywordSpec.safeParse({ industry: "Software", position: "Lead", countryCode: "QQ" }).success).toBe(false);
    const fixture = strategistFixture({ method: "keyword", evidence: [] });
    expect(fixture.keywords).toHaveLength(10);
    expect(strategistOutput.safeParse({ ...fixture, keywords: [{ ...fixture.keywords[0], countryCode: "GB" }] }).success).toBe(false);
  });
  test("identity ignores case, whitespace and refresh policy while material filters remain distinct", () => {
    const first = { industry: " Software  Systems ", position: "Director", countryCode: "India", filters: { location: " Pune ", seniority: "Director" } };
    const second = { industry: "software systems", position: "DIRECTOR", countryCode: "IN", policy: "refresh" as const, filters: { seniority: " director ", location: "pune" } };
    expect(keywordKey(first)).toBe(keywordKey(second));
    expect(keywordKey(first)).not.toBe(keywordKey({ ...second, filters: { ...second.filters, location: "Mumbai" } }));
    expect(keywordSpec.safeParse({ ...second, page: 4 }).success).toBe(false);
  });
  test("company fixture takes supplied names and cannot supply individual job titles", () => {
    const fixture = strategistFixture({ method: "company", candidates: [{ name: "Fixture Company", domain: null, industry: null, geography: null }], evidence: ["candidate:0"] });
    expect(fixture.companies[0]).toMatchObject({ name: "Fixture Company", domain: null });
    expect(strategistOutput.safeParse({ ...fixture, companies: [{ ...fixture.companies[0], titles: ["CEO"] }] }).success).toBe(false);
  });
});
