import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { storableV2Output } from "./persist";
import type { V2Output } from "./types";

test("the stored output keeps the plain text and only a hash of the model's HTML", () => {
  const output = JSON.parse(readFileSync("src/lib/agent-prompts/v2/agent-02/example-output.json", "utf8")) as V2Output;
  const stored = storableV2Output(output);
  expect(stored.history_draft!.Body_Text).toBe(output.history_draft!.Body_Text);
  expect(stored.history_draft!.Body_HTML).toEqual({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/), matchesRendered: true });
  expect(JSON.stringify(stored)).not.toContain("<table");
  expect(stored.sales_intelligence).toEqual(output.sales_intelligence);
});
