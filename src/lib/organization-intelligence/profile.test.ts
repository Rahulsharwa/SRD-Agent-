import { describe, expect, test } from "bun:test";
import { groundWebsiteFacts } from "./analyze";
import { approvalSchema, blankFields, blankProfile, SERVICE_FIELDS, type WebsiteProposal } from "./profile";
import { parseWebsite, selectWebsiteAddress } from "./website";

describe("organization profile approval", () => {
  test("requires the organization name and names for included services", () => {
    const profile = blankProfile("Example Co");
    expect(approvalSchema.safeParse({ baseVersion: 0, profile }).success).toBe(true);
    expect(approvalSchema.safeParse({ baseVersion: 0, profile: blankProfile() }).success).toBe(false);
    profile.services.push(blankFields(SERVICE_FIELDS));
    expect(approvalSchema.safeParse({ baseVersion: 0, profile }).success).toBe(false);
  });

  test("rejects client-chosen approval metadata", () => {
    const input = { baseVersion: 0, profile: blankProfile("Example Co"), approvedBy: "not-the-session-user" };
    expect(approvalSchema.safeParse(input).success).toBe(false);
  });
});

describe("website analysis", () => {
  test("accepts a plain HTTPS website and rejects unsupported destinations", () => {
    expect(parseWebsite("https://company.example/about#team").href).toBe("https://company.example/about");
    for (const url of ["https://localhost", "https://127.1", "https://[::1]", "https://0x7f000001",
      "http://company.example", "https://foo:bar@company.example", "https://company.example:8080",
      "https://company.example/?key=private", "https://company.example."]) {
      expect(() => parseWebsite(url)).toThrow();
    }
  });

  test("rejects mixed public and private DNS answers", () => {
    const publicAnswer = { address: "8.8.8.8", family: 4 };
    expect(selectWebsiteAddress([publicAnswer])).toBe(publicAnswer);
    for (const address of ["10.1.1.1", "169.254.169.254", "192.0.2.1", "::ffff:8.8.8.8", "2::1", "2002::1"]) {
      const family = address.includes(":") ? 6 : 4;
      expect(() => selectWebsiteAddress([publicAnswer, { address, family }])).toThrow();
    }
  });

  test("keeps only values and quotes that appeared on the cited page", () => {
    const pages = [{ url: "https://company.example/", text: "Example Co offers training to architects." }];
    const facts: WebsiteProposal["facts"] = [
      { field: "company_name", value: "Example Co", quote: "Example Co offers training to architects.", page: 0 },
      { field: "service", value: "Audit", quote: "Example Co offers training to architects.", page: 0 },
      { field: "proof", value: "Double sales", quote: "Our clients double sales in a year.", page: 0 },
      { field: "company_name", value: "Example Co", quote: "Example Co offers training to architects.", page: 1 },
    ];
    const supported = { field: "positions", value: "Design directors", quote: pages[0].text, page: 0 } as const;
    expect(groundWebsiteFacts(facts, pages, [supported, { ...supported, page: 1 }])).toEqual({
      sources: [pages[0].url], facts: [facts[0]], suggestions: [supported],
    });
  });
});
