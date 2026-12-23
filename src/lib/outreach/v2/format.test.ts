import { describe, expect, test } from "bun:test";
import { FIRST_TOUCH_CLOSURE, FIRST_TOUCH_OPENER, firstTouchFormatIssues, followUpFormatIssues } from "./format";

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

describe("the follow-up format", () => {
  const signature = "Team Harbor";
  const footer = "Reply stop to end follow-ups.";
  const body = (parts: string[]) => [...parts, "All the best,", signature, footer].join("\n\n");
  const fu = (sequence: number, text: string, sentBodies: string[] = []) =>
    followUpFormatIssues({ subject: "Re: Lina, depot training", body: text }, { sequence, signature, footer, sentBodies });
  const good = body(["Dear Lina,", "One practical idea you can use whether or not we talk, from teams that train new depot staff every month.",
    "- Score each task 0, 1 or 2 by how independently it is done.\n- Review the scores with the manager after two weeks.",
    "Would that fit how your team reviews training today?"]);

  test("a follow-up with new bullets and one question passes", () => {
    expect(fu(1, good).errors).toEqual([]);
  });
  test("the first email's opener or closure is refused", () => {
    expect(fu(1, good.replace("One practical idea", `${FIRST_TOUCH_OPENER} One practical idea`)).errors.join(" ")).toContain("60-second opener");
    expect(fu(1, good.replace("Would that fit", `${FIRST_TOUCH_CLOSURE}\n\nWould that fit`)).errors.join(" ")).toContain("closing line");
  });
  test("a nudge or a missed-email claim is refused", () => {
    expect(fu(2, good.replace("One practical idea", "Just checking in. One practical idea")).errors.join(" ")).toContain("new reason");
  });
  test("follow-ups 1–3 ask exactly one question", () => {
    expect(fu(2, good.replace("today?", "today? And next month?")).errors).toContain("Ask exactly one easy-to-answer question.");
    expect(fu(3, good.replace("today?", "today.")).errors).toContain("Ask exactly one easy-to-answer question.");
  });
  test("follow-up 4 is an explicit final note, with at most one question", () => {
    expect(fu(4, good).errors).toContain("Follow-up 4 says plainly that it is your final note.");
    const final = good.replace("One practical idea", "This is my last note, so one practical idea").replace("today?", "today. No reply is needed.");
    expect(fu(4, final).errors).toEqual([]);
  });
  test("a bullet already sent is refused", () => {
    const sent = body(["Dear Lina,", "Earlier.", "- Score each task 0, 1 or 2 by how independently it is done.\n- Something else entirely.", "Ok?"]);
    expect(fu(2, good, [sent]).errors.join(" ")).toContain("already sent");
  });
  test("word count outside 50–100 is a warning, not an error", () => {
    const short = body(["Dear Lina,", "- One.\n- Two.", "Fit?"]);
    expect(fu(1, short).errors).toEqual([]);
    expect(fu(1, short).warnings.join(" ")).toContain("50–100");
  });
});
