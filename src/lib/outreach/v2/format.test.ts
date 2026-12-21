import { describe, expect, test } from "bun:test";
import { FIRST_TOUCH_CLOSURE, FIRST_TOUCH_OPENER, firstTouchFormatIssues } from "./format";

const knowledge = { signature: "Rahul\nProTech Savvy", footer: "Reply stop to end follow-ups.", firstName: "Saurabh" };
const body = (over: Partial<Record<"greeting" | "opener" | "intro" | "bullets" | "question" | "closure" | "signOff", string>> = {}) => [
  over.greeting ?? "Dear Saurabh,",
  over.opener ?? FIRST_TOUCH_OPENER,
  over.intro ?? "I'm reaching out from ProTech Savvy, an enterprise technology training partner. Given your transformation focus at Sulzer, practical AI and data learning may be relevant to your teams.",
  over.bullets ?? "- Hands-on AI and automation training\n- Role-based data analytics exercises\n- Practical assessments to evaluate learning outcomes",
  over.question ?? "Are AI or data skills a priority for your teams in 2027?",
  over.closure ?? FIRST_TOUCH_CLOSURE,
  `${over.signOff ?? "All the best,"}\nRahul\nProTech Savvy`,
  "Reply stop to end follow-ups.",
].join("\n\n");
const subject = "Saurabh, AI upskilling for Sulzer teams";

describe("I02: the mandatory first-touch format", () => {
  test("the spec's example passes", () => {
    expect(firstTouchFormatIssues({ subject, body: body() }, knowledge)).toEqual([]);
  });
  test("curly apostrophes in the fixed phrases are accepted", () => {
    expect(firstTouchFormatIssues({ subject, body: body().replaceAll("'", "’") }, knowledge)).toEqual([]);
  });
  test("a lead-in line right above the bullets is part of the introduction", () => {
    const issues = firstTouchFormatIssues({ subject, body: body({ intro: "We train enterprise teams. Three ways we help:", bullets: "- One\n- Two" })
      .replace("Three ways we help:\n\n- One", "Three ways we help:\n- One") }, knowledge);
    expect(issues).toEqual([]);
  });
  test("the subject starts with the first name", () => {
    expect(firstTouchFormatIssues({ subject: "AI upskilling for Sulzer", body: body() }, knowledge).join(" ")).toContain('"Saurabh, "');
  });
  test("the opener and closure are exact, once, in place", () => {
    expect(firstTouchFormatIssues({ subject, body: body({ opener: "Hope you are well." }) }, knowledge).join(" ")).toContain("second paragraph is exactly");
    expect(firstTouchFormatIssues({ subject, body: body({ closure: "Even a one-line reply would be appreciated." }) }, knowledge).join(" ")).toContain("closure is exactly");
  });
  test("the introduction is at most two sentences", () => {
    expect(firstTouchFormatIssues({ subject, body: body({ intro: "One. Two. Three." }) }, knowledge).join(" ")).toContain("at most two sentences");
  });
  test("2–3 bullets and exactly one question, last before the closure", () => {
    expect(firstTouchFormatIssues({ subject, body: body({ bullets: "- Only one" }) }, knowledge).join(" ")).toContain("2–3 short bullets");
    expect(firstTouchFormatIssues({ subject, body: body({ question: "Is this a priority? Or next year?" }) }, knowledge).join(" ")).toContain("exactly one question");
    expect(firstTouchFormatIssues({ subject, body: body({ question: "Let me know your thoughts." }) }, knowledge).join(" ")).toContain("one question");
  });
  test('"All the best," comes after the closure, then the signature', () => {
    expect(firstTouchFormatIssues({ subject, body: body({ signOff: "Regards," }) }, knowledge).join(" ")).toContain("All the best,");
  });
});
