import { describe, expect, test } from "bun:test";
import { countryCodeFor, keywordKey, keywordSpec } from "./keyword";
import { strategistOutput } from "./recommendation-schema";
import { organizationRecommendations } from "./targeting";
import { blankProfile } from "@/lib/organization-intelligence/profile";

function targeting(name: string, industry: string, roles: string, market: string) {
  const profile = blankProfile(name);
  profile.company.description = name === "ProTech Savvy" ? "Corporate learning and development, enterprise training" : "Precision tooling and manufacturing services";
  Object.assign(profile.sales, { icp: "Enterprise customers in the approved market", industries: industry, positions: roles, preferredMarkets: market });
  return profile;
}

describe("Discovery Strategist validation", () => {
  test("learning and development and manufacturing produce distinct approved recommendations", () => {
    const training = targeting("ProTech Savvy", "IT services, Enterprise software", "Head of L&D, Head of Talent Development", "");
    training.company.location = "Bengaluru, Karnataka, India";
    training.sales.icp = "Bengaluru-first enterprises that need training and leadership development";
    const trainingRows = organizationRecommendations({ method: "keyword", profile: training }).keywords;
    expect(trainingRows).toHaveLength(4);
    expect(trainingRows.every((row) => row.countryCode === "IN" && /Head of (L&D|Talent Development)/.test(row.position)
      && !/manufacturing|procurement/i.test(row.industry + row.position) && row.icpScore === null && row.confidence === null)).toBe(true);
    const factory = targeting("Tooling company", "Industrial Manufacturing", "Procurement Manager", "Germany");
    expect(organizationRecommendations({ method: "keyword", profile: factory }).keywords).toMatchObject([
      { industry: "Industrial Manufacturing", position: "Procurement Manager", countryCode: "DE" },
    ]);
  });
  test("does not infer targeting from company name or headquarters and respects exclusions", () => {
    const vague = blankProfile("Manufacturing and Procurement India");
    vague.company.location = "India";
    expect(organizationRecommendations({ method: "keyword", profile: vague })).toMatchObject({ keywords: [], missingInformation: [expect.stringContaining("Add organization targeting details")] });
    const profile = targeting("Organization", "SaaS, Manufacturing", "CHRO, Procurement Manager", "UK, India");
    Object.assign(profile.sales, { excludedIndustries: "Manufacturing", excludedRoles: "Procurement Manager", excludedCountries: "India" });
    expect(organizationRecommendations({ method: "keyword", profile }).keywords).toMatchObject([{ industry: "SaaS", position: "CHRO", countryCode: "GB" }]);
  });
  test("maps country aliases and rejects unknown or mismatched countries", () => {
    expect(countryCodeFor("  united states of america ")).toBe("US");
    expect(keywordSpec.parse({ industry: "Software", position: "Lead", countryCode: "India" }).countryCode).toBe("IN");
    expect(keywordSpec.safeParse({ industry: "Software", position: "Lead", countryCode: "QQ" }).success).toBe(false);
    const fixture = organizationRecommendations({ method: "keyword", profile: targeting("ProTech Savvy", "IT services", "Head of L&D", "India") });
    expect(fixture.keywords).toHaveLength(1);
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
    const fixture = organizationRecommendations({ method: "company", profile: targeting("ProTech Savvy", "IT services", "Head of L&D", "India"), candidates: [{ name: "Fixture Company", domain: null, industry: "IT services", geography: "India" }] });
    expect(fixture.companies[0]).toMatchObject({ name: "Fixture Company", domain: null });
    expect(strategistOutput.safeParse({ ...fixture, companies: [{ ...fixture.companies[0], titles: ["CEO"] }] }).success).toBe(false);
  });
});
