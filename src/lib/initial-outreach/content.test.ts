import { describe, expect, test } from "bun:test";
import { renderEmailHtml, validateEmailHtml } from "./content";

const body = "Hi Alex,\n\nCan we discuss reporting & planning?";
const base = { subject: "Reporting", Body_Text: body, Body_HTML: renderEmailHtml(body), personalization_summary: "", recommended_sales_angle: "", quality_score: 80 };

describe("initial outreach email HTML", () => {
  test("matches and reconstructs the safe table", () => {
    expect(validateEmailHtml(base)).toBe(base.Body_HTML);
    expect(base.Body_HTML).toContain("reporting &amp; planning");
    expect(base.Body_HTML).toContain("max-width:600px");
  });
  test("rejects active content, styles outside the template, and mismatched messages", () => {
    for (const html of [
      base.Body_HTML.replace("<td ", "<td onclick=\"alert(1)\" "),
      base.Body_HTML.replace("max-width:600px", "max-width:800px"),
      base.Body_HTML.replace("Hi Alex", "<img src=\"https://example.com/pixel\">Hi Alex"),
      base.Body_HTML.replace("Hi Alex", "Hi Drew"),
      base.Body_HTML + "<script>alert(1)</script>",
    ]) expect(() => validateEmailHtml({ ...base, Body_HTML: html })).toThrow();
  });
  test("rejects Markdown and preserves plain-text line breaks", () => {
    expect(() => validateEmailHtml({ ...base, Body_Text: "**Hi**", Body_HTML: renderEmailHtml("**Hi**") })).toThrow();
    const lines = "Hello Alex,\nGood morning.";
    expect(validateEmailHtml({ ...base, Body_Text: lines, Body_HTML: renderEmailHtml(lines) })).toContain("<br>");
  });
});
