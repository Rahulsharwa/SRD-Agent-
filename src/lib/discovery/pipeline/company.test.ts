import { describe, expect, test } from "bun:test";
import { discoveredCompany } from "./company";

const base = { company_name: "Reckitt", company_website: "http://www.reckitt.com", company_linkedin: "https://www.linkedin.com/company/reckitt", company_industry: "Consumer Goods", company_size: "10001+", email_1: "", email_2: "" };

describe("discoveredCompany", () => {
  test("uses the profile's website", () => {
    expect(discoveredCompany(base)).toEqual({
      name: "Reckitt", domain: "reckitt.com", linkedinUrl: "https://www.linkedin.com/company/reckitt",
      raw: { industry: "Consumer Goods", size: "10001+", website: "http://www.reckitt.com" },
    });
  });
  test("a short link gives way to a work address", () => {
    expect(discoveredCompany({ ...base, company_name: "JLL", company_website: "https://co.jll/4ozAe4W", email_1: "harjiv@jll.com" })?.domain).toBe("jll.com");
  });
  test("never a free-mail domain, and nothing without a company name", () => {
    expect(discoveredCompany({ ...base, company_website: "", email_1: "someone@gmail.com" })).toBeNull();
    expect(discoveredCompany({ ...base, company_name: " " })).toBeNull();
  });
});
