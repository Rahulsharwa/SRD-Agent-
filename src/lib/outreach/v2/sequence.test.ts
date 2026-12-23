import { describe, expect, test } from "bun:test";
import input from "@/lib/agent-prompts/v2/agent-02/example-input.json";
import { v2PackagePrompt } from "@/lib/agent-prompts/v2/agents";
import { sequenceOutputSchema } from "@/lib/agent-prompts/v2/agent-05/schema";
import { draft07Contract } from "@/lib/agent-prompts/contract";
import { detectPromptFramework, promptDraft, promptFrameworkIssues } from "@/lib/agent-prompts/config";
import { sequenceOutput } from "../../../../scripts/e2e/v2/synthetic";
import { mergeRewrite, sequenceForStep, sequenceIssues, splitSequence, stepForSequence, validateV2Sequence, type V2SequenceOutput } from "./sequence";
import { v2HtmlMatchesText } from "./html";
import type { V2Record } from "./types";

const record = input as unknown as V2Record;
const valid = () => sequenceOutput(record) as unknown as V2SequenceOutput;
const withEmail = (sequence: number, change: (body: string) => string) => {
  const output = valid();
  output.emails[sequence] = { ...output.emails[sequence]!, Body_Text: change(output.emails[sequence]!.Body_Text) };
  return output;
};

describe("Agent 05 sequence", () => {
  test("numbering converts in one place", () => {
    expect([0, 1, 2, 3, 4].map(stepForSequence)).toEqual([1, 2, 3, 4, 5]);
    expect([1, 2, 3, 4, 5].map(sequenceForStep)).toEqual([0, 1, 2, 3, 4]);
  });

  test("the schema accepts a whole sequence and a hold", () => {
    const contract = draft07Contract(sequenceOutputSchema as unknown as Record<string, unknown>);
    expect(() => contract.parse(valid())).not.toThrow();
    expect(() => contract.parse(sequenceOutput(record, { thin: true }))).not.toThrow();
  });

  test("a valid sequence passes every check", () => {
    const result = validateV2Sequence(valid(), record);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test("splits into a first touch and four planned follow-ups on the original subject", () => {
    const split = splitSequence(valid(), record);
    expect(split.map((email) => [email.step, email.agent])).toEqual([[1, "v2FirstTouch"], [2, "v2FollowUp"], [3, "v2FollowUp"], [4, "v2FollowUp"], [5, "v2FollowUp"]]);
    const first = split[0]!.output.history_draft!.Subject;
    for (const email of split.slice(1)) {
      const draft = email.output.history_draft!;
      expect(draft.Subject).toBe(`Re: ${first}`);
      expect([draft.Thread_ID, draft.In_Reply_To, draft.References.length]).toEqual([null, null, 0]);
      expect(v2HtmlMatchesText(draft.Body_HTML, draft.Body_Text)).toBe(true);
      expect(email.record.context.planned).toBe(true);
      expect(email.record.state.sequence).toBe(email.step - 1);
    }
  });

  test("a genuine blocker writes nothing and is valid as a hold", () => {
    const held = sequenceOutput(record, { thin: true }) as unknown as V2SequenceOutput;
    expect(held.emails).toEqual([]);
    expect(validateV2Sequence(held, record).ok).toBe(true);
    const dressed = { ...held, emails: valid().emails };
    expect(validateV2Sequence(dressed, record).errors.join(" ")).toContain("must not carry a draft");
  });

  test("a follow-up may not claim the recipient opened, read or ignored anything", () => {
    const output = sequenceOutput(record, { engagementClaim: true }) as unknown as V2SequenceOutput;
    expect(validateV2Sequence(output, record).errors.join(" ")).toContain("Email 2 must not say or imply");
    for (const phrase of ["I know you haven't had a chance to reply.", "Just bumping this up.", "You may have missed it."]) {
      expect(sequenceIssues(withEmail(2, (body) => body.replace("Here is how", `${phrase} Here is how`)).emails, record).join(" ")).toContain("Email 3 must not");
    }
  });

  test("angles are fixed and never repeated", () => {
    const output = valid();
    output.emails[3] = { ...output.emails[3]!, angle: "proof" };
    const errors = sequenceIssues(output.emails, record).join(" ");
    expect(errors).toContain("one is repeated");
    expect(errors).toContain("Email 4 takes the Objection angle");
  });

  test("exactly five emails, in order", () => {
    const output = valid();
    output.emails = output.emails.slice(0, 4);
    expect(sequenceIssues(output.emails, record).join(" ")).toContain("exactly 5 emails");
  });

  test("one ask per email", () => {
    const issues = sequenceIssues(withEmail(1, (body) => body.replace("Would that fit", "Is this useful? Would that fit")).emails, record);
    expect(issues.join(" ")).toContain("Email 2 must ask exactly one question (it asks 2)");
  });

  test("no unfilled placeholders", () => {
    for (const placeholder of ["[Company]", "{{first_name}}", "TBD"]) {
      const issues = sequenceIssues(withEmail(2, (body) => body.replace("Here is how", `For ${placeholder}, here is how`)).emails, record);
      expect(issues.join(" ")).toContain("Email 3 has an unfilled placeholder");
    }
  });

  test("figures must come from approved claims or research", () => {
    const issues = sequenceIssues(withEmail(2, (body) => body.replace("Here is how", "Teams saw 47% fewer errors. Here is how")).emails, record);
    expect(issues.join(" ")).toContain('Email 3 states "47%"');
  });

  test("bullets are not repeated across emails", () => {
    const output = valid();
    const firstBullet = output.emails[1]!.Body_Text.split("\n").find((line) => line.startsWith("- "))!;
    output.emails[3] = { ...output.emails[3]!, Body_Text: output.emails[3]!.Body_Text.replace(/^- .*$/m, firstBullet) };
    expect(sequenceIssues(output.emails, record).join(" ")).toContain("Email 4 repeats a bullet of email 2");
  });

  test("a rewrite keeps the other four exactly and answers only for its own email", () => {
    const current = valid().emails;
    const model = sequenceOutput({ ...record, rewrite: { sequence: 2, instruction: "Shorter." } }) as unknown as V2SequenceOutput;
    model.emails[1] = { ...model.emails[1]!, Body_Text: "changed by the model" };
    const merged = mergeRewrite(model, 2, current);
    expect(merged.emails[1]!.Body_Text).toBe(current[1]!.Body_Text);
    expect(merged.emails[2]!.Body_Text).toContain("Rewritten as asked");
    // A kept email that breaks a rule (e.g. one already sent) does not fail the rewrite of another.
    const kept = [...current];
    kept[4] = { ...kept[4]!, Body_Text: `${kept[4]!.Body_Text} Any thoughts? Or questions?` };
    expect(validateV2Sequence(mergeRewrite(model, 2, kept), record, { only: 2 }).ok).toBe(true);
    expect(validateV2Sequence(mergeRewrite(model, 2, kept), record).ok).toBe(false);
  });

  test("the composed prompt is a V2.0 ten-section prompt under the limit", () => {
    const prompt = v2PackagePrompt("v2Sequence", "Northwind");
    expect(detectPromptFramework(prompt.systemPrompt)).toBe("v2-10");
    expect(promptFrameworkIssues(prompt.systemPrompt)).toEqual([]);
    expect(() => promptDraft.parse({ ...prompt, summary: "Agent 05" })).not.toThrow();
    expect(prompt.systemPrompt.length).toBeLessThan(40_000);
    expect(prompt.systemPrompt).toContain("respectful_close");
    expect(prompt.systemPrompt).not.toContain("Emailit HTML specification");
    expect(prompt.systemPrompt).not.toMatch(/\bAgentSDR\b/);
    expect(prompt.userPrompt).toContain("{{ JSON.stringify($json) }}");
  });
});
