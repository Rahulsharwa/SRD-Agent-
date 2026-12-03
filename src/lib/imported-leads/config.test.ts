import { describe, expect, test } from "bun:test";
import { identityKeys, linkedinUrl, validateContact } from "./config";

describe("imported CRM contact identity", () => {
  test("compares normalized email, regional LinkedIn profile URLs, and contact plus company", () => {
    const left = { Email: " Alex@EXAMPLE.COM ", "LinkedIn URL": "https://in.linkedin.com/in/Alex-Cruz/?trk=profile", Name: "Alex  Cruz", Company: "Fixture Tools, Inc." };
    const right = { Email: "alex@example.com", "LinkedIn URL": "www.linkedin.com/in/alex-cruz", Name: "alex cruz", Company: "fixture tools inc" };
    expect(identityKeys(left)).toEqual(identityKeys(right));
    expect(identityKeys(left)).toHaveLength(3);
  });

  test("rejects URLs outside LinkedIn personal profiles", () => {
    for (const value of ["https://evil.example/linkedin.com/in/alex", "https://www.linkedin.com.evil.example/in/alex",
      "https://user@www.linkedin.com/in/alex", "https://www.linkedin.com/company/alex", "https://www.linkedin.com/in/alex%2Fother"]) {
      expect(linkedinUrl(value)).toBe("");
    }
  });

  test("requires a stable identity and reports malformed mapped contacts", () => {
    expect(validateContact({ Name: "Alex" }).errors.length).toBe(1);
    expect(validateContact({ Name: "Alex", Company: "Fixture" }).errors).toEqual([]);
    expect(validateContact({ Email: "invalid", "LinkedIn URL": "https://example.com", "Company Website": "javascript:alert(1)" }).errors.length).toBe(4);
    expect(validateContact({ Email: " ALEX@example.com " }).values.Email).toBe("alex@example.com");
  });
});
