import { describe, expect, test } from "bun:test";
import { bulletLines, emailQualityIssues, isShortMessage } from "./quality";

const good = `Hi Priya,

Noticed Acme opened two new offices in Riyadh this year. Teams at that stage usually outgrow manual onboarding first.

- Cuts new-hire setup from days to hours
- Helped Globex onboard 400 people in one quarter
- A 10-minute look at a working example is all it takes

Would it be a bad idea to send over the example?

Sam`;

describe("emailQualityIssues", () => {
  test("a well-formed email passes", () => expect(emailQualityIssues({ subject: "riyadh onboarding", body: good })).toEqual([]));

  test("needs 2-3 bullets", () => {
    const issues = emailQualityIssues({ body: good.replace(/- .*\n/g, "") + "\nOne more sentence that makes this a longer message than a short confirmation would be, clearly." });
    expect(issues[0]).toContain("2 or 3 bullet points");
  });

  test("more than three bullets", () => {
    expect(emailQualityIssues({ body: good.replace("- A 10", "- Extra point here\n- A 10") }).join(" ")).toContain("at most 3");
  });

  test("a short confirmation needs no bullets", () => {
    expect(isShortMessage("Hi Priya,\n\nTuesday at 3pm works, see you then.\n\nSam")).toBe(true);
    expect(emailQualityIssues({ body: "Hi Priya,\n\nTuesday at 3pm works, see you then.\n\nSam", reply: true })).toEqual([]);
  });

  test("filler and pressure phrases", () => {
    expect(emailQualityIssues({ body: good.replace("Noticed", "I hope this email finds you well. Noticed") }).join(" ")).toContain("filler");
    expect(emailQualityIssues({ body: good.replace("Would it", "Just bumping this. Would it") }).join(" ")).toContain("filler");
  });

  test("fake Re: on a first email", () => {
    expect(emailQualityIssues({ subject: "Re: quick question", body: good }).join(" ")).toContain("fake");
    expect(emailQualityIssues({ subject: "Re: quick question", body: good, reply: true })).toEqual([]);
  });

  test("one link at most; the booking link token counts", () => {
    expect(emailQualityIssues({ body: good + "\nhttps://a.example\n{{booking_link}}" }).join(" ")).toContain("one link");
  });

  test("bullets may not repeat an earlier email's", () => {
    expect(emailQualityIssues({ body: good, previousBodies: [good] }).join(" ")).toContain("repeat bullets");
  });
});

test("bulletLines reads dash, star, dot and numbered bullets", () => {
  expect(bulletLines("- a\n* b\n• c\n1. d\nplain")).toEqual(["a", "b", "c", "d"]);
});
