import { describe, expect, test } from "bun:test";
import { bodySimilarity, normalizeSubject, uniquenessProblem } from "./uniqueness";

const none = { sameStepSubjects: [], ownSubjects: [], sameStepBodies: [] };
const body = "Hi Jane, I saw Acme opened a second warehouse in Rotterdam this autumn. Teams scaling that fast often struggle with dispatch visibility. Worth a short call next week?";

describe("uniqueness", () => {
  test("subjects compare without case, punctuation or a reply prefix", () => {
    expect(normalizeSubject("Re: Rotterdam warehouse — dispatch?")).toBe(normalizeSubject("rotterdam WAREHOUSE dispatch"));
  });
  test("a fresh email passes", () => {
    expect(uniquenessProblem({ subject: "Rotterdam dispatch", body }, none)).toBeNull();
  });
  test("another lead's subject for the step is rejected", () => {
    expect(uniquenessProblem({ subject: "Rotterdam dispatch", body }, { ...none, sameStepSubjects: ["rotterdam  DISPATCH"] })).toMatch(/Another lead/);
  });
  test("the lead's own earlier subject is rejected", () => {
    expect(uniquenessProblem({ subject: "Rotterdam dispatch", body }, { ...none, ownSubjects: ["Rotterdam dispatch"] })).toMatch(/other steps/);
  });
  test("a near-copy body is rejected, a different one is not", () => {
    const copy = body.replace("Jane", "John").replace("Acme", "Bolt");
    expect(bodySimilarity(body, copy)).toBeGreaterThan(0.6);
    expect(uniquenessProblem({ subject: "New", body }, { ...none, sameStepBodies: [body] })).toMatch(/nearly identical/);
    expect(uniquenessProblem({ subject: "New", body }, { ...none, sameStepBodies: ["Hello Sam, congratulations on the Series B. Curious how billing is holding up?"] })).toBeNull();
  });
});
