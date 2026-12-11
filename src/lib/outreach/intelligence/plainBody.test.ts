import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { checkedText, plainEmailBody } from "./policy";
import { bulletLines } from "@/lib/email/quality";

describe("plainEmailBody", () => {
  test("turns a model's bullet list into • bullets that pass both the email check and the writing system", () => {
    const body = "Hi Ananya,\n\nTwo ideas:\n\n- Role-tailored tracks across Cloud and AI.\n* Over **5,000** professionals trained.\n• Cohorts sized to each team.\n\nWould a sample outline help?";
    const plain = plainEmailBody(body);
    assert.equal(plain, "Hi Ananya,\n\nTwo ideas:\n\n• Role-tailored tracks across Cloud and AI.\n• Over 5,000 professionals trained.\n• Cohorts sized to each team.\n\nWould a sample outline help?");
    assert.throws(() => checkedText({ subject: "Outline for Lowe's India", body }));
    assert.equal(checkedText({ subject: "Outline for Lowe's India", body: plain }).body, plain);
    assert.equal(bulletLines(plain).length, 3);
  });

  test("drops headings, quotes and code fences, unwraps __bold__", () => {
    assert.equal(plainEmailBody("## Why now\n> quoted\n```\nx\n```\n__key__ point"), "Why now\nquoted\nx\nkey point");
  });

  test("leaves plain text, hyphenated words and dashes alone", () => {
    const text = "Hi Karthik,\n\nYour 4 MCP servers - 66 tools - stand out. A well-run cohort helps.\n\nThanks,\nLavanya";
    assert.equal(plainEmailBody(text), text);
  });

  test("does not hide links: they are still refused", () => {
    const body = plainEmailBody("See [our outline](https://example.com).");
    assert.throws(() => checkedText({ subject: "Outline", body }));
  });
});
