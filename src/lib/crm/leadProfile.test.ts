import { describe, expect, test } from "bun:test";
import { buildLeadProfile, monthYear, period, roleLabel, skillList } from "./leadProfile";

describe("leadProfile", () => {
  test("nothing found and nothing researched is no profile", () => {
    expect(buildLeadProfile({ discovery: null, research: null })).toBeNull();
  });

  test("dates read as month and year", () => {
    expect(monthYear("2024-01-01T00:00:00+00:00")).toBe("Jan 2024");
    expect(monthYear("2019")).toBe("2019");
    expect(monthYear("")).toBeNull();
    expect(period("2020-07-01", "2023-09-01", false)).toBe("Jul 2020 – Sep 2023");
    expect(period("2024-01-01", null, true)).toBe("Jan 2024 – Present");
    expect(period(null, null, false)).toBeNull();
  });

  test("a title that already names the company is not repeated", () => {
    expect(roleLabel({ title: "Executive Director at JLL Business Services", company: "JLL" })).toBe("Executive Director at JLL Business Services");
    expect(roleLabel({ title: "CTO", company: "Acme" })).toBe("CTO at Acme");
    expect(roleLabel({ title: "Acme CTO", company: "acme" })).toBe("Acme CTO");
    expect(roleLabel({ title: "", company: "Acme" })).toBe("Acme");
  });

  test("skills merge without duplicates", () => {
    expect(skillList("A, B", "b, C,  ,A")).toEqual(["A", "B", "C"]);
  });

  test("a SignalHire profile becomes roles, contacts and a short summary", () => {
    const long = Array.from({ length: 80 }, (_, i) => `w${i}`).join(" ");
    const profile = buildLeadProfile({
      discovery: {
        enrichment: {
          headline: "GCC Leader", location: "Gurugram", job_title: "Executive Director", company_name: "JLL",
          current_job_start_date: "2024-01-01T00:00:00+00:00", company_size: "10000+", company_industry: "Real Estate",
          email_1: "a@jll.com", email_2: "a@old.net", mobile_1: "+1 215", mobile_2: "",
          professional_summary: long, key_expertise: "Ops, Delivery",
          last_experience: "Consultant at Self-employed (2020-07-01 – 2023-09-01)",
          experience_history_json: [
            { title: "Executive Director", company: "JLL", started: "2024-01-01", ended: "", current: true },
            { title: "", company: "", started: "", ended: "", current: false },
          ],
        },
        outreachEmail: "a@jll.com", verifyStatus: "done", campaign: "GCC leaders", createdAt: new Date("2026-12-20T10:00:00Z"),
      },
      research: null,
    })!;
    expect(profile.current).toEqual({ title: "Executive Director", company: "JLL", period: "Jan 2024 – Present", location: null });
    expect(profile.previous?.title).toBe("Consultant at Self-employed");
    expect(profile.experience).toHaveLength(1);
    expect(profile.emails).toEqual(["a@jll.com", "a@old.net"]);
    expect(profile.phones).toEqual(["+1 215"]);
    expect(profile.emailVerified).toBe(true);
    expect(profile.summary?.endsWith("…")).toBe(true);
    expect(profile.fullSummary).toBe(long);
    expect(profile.source).toEqual({ campaign: "GCC leaders", discoveredAt: "2026-12-20T10:00:00.000Z" });
    expect(profile.research).toBeNull();
  });

  test("research alone still makes a profile; Unknown ratings are left out", () => {
    const profile = buildLeadProfile({
      discovery: null,
      research: { report: { summary: "Runs shared services.", icpFit: { value: "High", reason: "GCC head", evidence: [] }, temperature: { value: "Unknown", reason: "", evidence: [] } }, researchedAt: "2026-12-20" },
    })!;
    expect(profile.research).toMatchObject({ summary: "Runs shared services.", icpFit: "High", temperature: null });
    expect(profile.source).toBeNull();
  });
});
