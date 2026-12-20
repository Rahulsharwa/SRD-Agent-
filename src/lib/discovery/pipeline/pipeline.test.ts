import { describe, expect, test } from "bun:test";
import { nextEmailToCheck, selectOutreachEmail } from "./email";
import { creditsLeftHeader, researchHook, rowFor, signalHireResponse, structureCandidate } from "./signalhire";
import { pipelineSwitches } from "./types";

// The sync-mode answer from SignalHire's Person API docs, trimmed.
const documented = [{
  item: "https://www.linkedin.com/in/jane-doe-123",
  status: "success",
  candidate: {
    uid: "7a2b0000000000000000000000000001",
    fullName: "Jane Doe",
    headLine: "Head of Growth at Acme",
    summary: "Builds B2B growth teams.",
    locations: [{ name: "Dubai, United Arab Emirates" }],
    skills: ["Demand Generation", "SaaS", "n/a"],
    contacts: [
      { type: "email", value: "jane@gmail.com", rating: "80", subType: "personal" },
      { type: "phone", value: "+971500000000", rating: "100", subType: "work_phone" },
      { type: "email", value: "Jane@Acme.com", rating: "100", subType: "work" },
      { type: "phone", value: "+971511111111", rating: "90", subType: "mobile" },
    ],
    social: [{ type: "li", link: "https://www.linkedin.com/in/jane-doe-123" }],
    experience: [
      { position: "Head of Growth", company: "Acme", current: true, started: "2023-03", ended: "n/a",
        companyUrl: "https://www.linkedin.com/company/acme", companySize: "51-200", industry: "Software", website: "acme.com" },
      { position: "Marketing Manager", company: "Globex", current: false, started: "2019-01", ended: "2023-02" },
    ],
    education: [{ university: "AUS", faculty: "Marketing", degree: ["BBA"], startedYear: "2012", endedYear: "2016" }],
  },
}];

describe("structureCandidate", () => {
  test("maps the documented response into the campaign's fields", () => {
    const rows = signalHireResponse.parse(documented);
    const lead = structureCandidate(rows[0], { creditsLeft: 41, now: new Date("2026-12-10T00:00:00Z") });
    expect(lead).toMatchObject({
      person_name: "Jane Doe", linkedin_url: "https://www.linkedin.com/in/jane-doe-123", location: "Dubai, United Arab Emirates",
      headline: "Head of Growth at Acme", source_uid: "7a2b0000000000000000000000000001",
      job_title: "Head of Growth", company_name: "Acme", company_website: "acme.com",
      company_linkedin: "https://www.linkedin.com/company/acme", company_industry: "Software", company_size: "51-200",
      current_job_start_date: "2023-03",
      email_1: "jane@acme.com", email_2: "jane@gmail.com", mobile_1: "+971511111111", mobile_2: "+971500000000",
      total_emails: 2, total_mobiles: 2,
      professional_summary: "Builds B2B growth teams.", key_expertise: "Demand Generation, SaaS",
      last_experience: "Marketing Manager at Globex (2019-01 – 2023-02)",
      education_history: "BBA, Marketing — AUS (2012 – 2016)",
      research_hook: "Head of Growth at Acme since 2023-03, previously Marketing Manager at Globex",
      contact_status: "contacts_found", enriched_at: "2026-12-10T00:00:00.000Z", credits_left: 41,
    });
    expect(lead.experience_history_json.length).toBe(2);
  });

  test("keeps the n8n fields: last role, career counts, history, qualification and the raw profile", () => {
    const rows = signalHireResponse.parse([{ ...documented[0], candidate: {
      ...documented[0].candidate, experienceYears: 11,
      experience: [
        { position: "Marketing Manager", company: "Globex", current: false, started: "2019-01-01T00:00:00+00:00", ended: "2023-02-28T00:00:00+00:00",
          location: "Dubai", industry: "Retail", website: "globex.com", companyUrl: "https://www.linkedin.com/company/globex", summary: "Ran demand gen." },
        { position: "Head of Growth", company: "Acme", current: true, started: "2023-03-01T00:00:00+00:00", location: "Dubai, UAE",
          summary: "Owns pipeline.", staffCount: "140", companySize: "51-200", industry: "Software", website: "acme.com" },
        { position: "Analyst", company: "Initech", current: false, started: "2016-06-01", ended: "2018-12-31" },
      ],
    } }]);
    const lead = structureCandidate(rows[0], { creditsLeft: 1 });
    expect(lead).toMatchObject({
      experience_years: 11, job_title: "Head of Growth", current_job_start_date: "2023-03-01", current_job_location: "Dubai, UAE",
      current_job_summary: "Owns pipeline.", company_staff_count: "140", current_experience: "Head of Growth | Acme",
      last_job_title: "Marketing Manager", last_company_name: "Globex", last_company_website: "globex.com",
      last_company_linkedin: "https://www.linkedin.com/company/globex", last_company_industry: "Retail", last_job_location: "Dubai",
      last_job_start_date: "2019-01-01", last_job_end_date: "2023-02-28", last_job_summary: "Ran demand gen.",
      summary: "Builds B2B growth teams.", short_summary: "Builds B2B growth teams.", all_skills: "Demand Generation, SaaS",
      total_positions: 3, current_positions: 1, previous_positions: 2, qualification_status: "ready",
      data_source: "SignalHire", source_status: "success",
    });
    expect(lead.experience_history_json.map((job) => job.company)).toEqual(["Acme", "Globex", "Initech"]);
    expect(lead.experience_history?.split("\n\n")[0]).toBe("1. Head of Growth\nCompany: Acme\nPeriod: 2023-03-01 to Present\nLocation: Dubai, UAE\nSummary: Owns pipeline.");
    expect((lead.raw as { fullName: string }).fullName).toBe("Jane Doe");
  });

  test("several current roles or no email need review", () => {
    const twoJobs = signalHireResponse.parse([{ item: "https://linkedin.com/in/x", status: "success", candidate: { fullName: "X",
      contacts: [{ type: "email", value: "x@a.com" }],
      experience: [{ position: "CEO", company: "A", current: true }, { position: "Advisor", company: "B", current: true }] } }]);
    expect(structureCandidate(twoJobs[0], { creditsLeft: null }).qualification_status).toBe("review");
    const noEmail = signalHireResponse.parse([{ item: "https://linkedin.com/in/y", status: "success", candidate: { fullName: "Y",
      experience: [{ position: "CEO", company: "A", current: true }] } }]);
    expect(structureCandidate(noEmail[0], { creditsLeft: null }).qualification_status).toBe("missing_contact");
  });

  test("an empty candidate has no contacts", () => {
    const [row] = signalHireResponse.parse([{ item: "https://linkedin.com/in/x", status: "success", candidate: { fullName: "X" } }]);
    const lead = structureCandidate(row, { creditsLeft: null });
    expect(lead.contact_status).toBe("no_contacts");
    expect(lead.email_1).toBe("");
  });

  test("finds the row for a URL SignalHire normalised", () => {
    const rows = signalHireResponse.parse([{ item: "https://uk.linkedin.com/in/Jane-Doe-123/", status: "failed" }, { item: "https://linkedin.com/in/other", status: "failed" }]);
    expect(rowFor(rows, "https://www.linkedin.com/in/jane-doe-123")?.item).toBe("https://uk.linkedin.com/in/Jane-Doe-123/");
  });

  test("reads the credits header", () => {
    expect(creditsLeftHeader("12")).toBe(12);
    expect(creditsLeftHeader(null)).toBe(null);
    expect(creditsLeftHeader("")).toBe(null);
  });

  test("hook falls back to the headline", () => {
    expect(researchHook({ job_title: "", company_name: "", current_job_start_date: "", last_experience: "", headline: "Founder", key_expertise: "" })).toBe("Founder");
  });
});

describe("selectOutreachEmail (the n8n selection node)", () => {
  test("valid wins over role_based, whatever the order", () => {
    expect(selectOutreachEmail([{ email: "info@a.com", status: "role_based" }, { email: "j@a.com", status: "valid" }]))
      .toEqual({ email: "j@a.com", status: "valid" });
  });
  test("role_based counts as valid", () => {
    expect(selectOutreachEmail([{ email: "info@a.com", status: "role_based" }])).toEqual({ email: "info@a.com", status: "valid" });
  });
  test("nothing sendable keeps the last address as invalid", () => {
    expect(selectOutreachEmail([{ email: "a@a.com", status: "invalid" }, { email: "b@a.com", status: "catch_all" }]))
      .toEqual({ email: "b@a.com", status: "invalid" });
  });
  test("no addresses", () => {
    expect(selectOutreachEmail([])).toEqual({ email: null, status: "invalid" });
  });
});

describe("nextEmailToCheck", () => {
  test("checks email_1 first", () => expect(nextEmailToCheck(["a@x.com", "b@x.com"], [])).toBe("a@x.com"));
  test("stops when email_1 is valid", () => expect(nextEmailToCheck(["a@x.com", "b@x.com"], [{ email: "a@x.com", status: "valid" }])).toBe(null));
  test("falls back to email_2", () => expect(nextEmailToCheck(["a@x.com", "b@x.com"], [{ email: "a@x.com", status: "invalid" }])).toBe("b@x.com"));
  test("done after both", () => expect(nextEmailToCheck(["a@x.com", "b@x.com"], [{ email: "a@x.com", status: "invalid" }, { email: "b@x.com", status: "unknown" }])).toBe(null));
});

test("phase switches default on", () => {
  expect(pipelineSwitches(undefined)).toEqual({ enrich: true, verify: true, research: true, sync: true });
  expect(pipelineSwitches({ research: false })).toEqual({ enrich: true, verify: true, research: false, sync: true });
});
