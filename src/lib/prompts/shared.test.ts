import { describe, expect, test } from "bun:test";
import { SHARED_PROMPTS } from "./shared";
import { fillPrompt, promptVariableNames } from "./template";

describe("shared prompts", () => {
  test("structured output names the function", () => {
    const template = SHARED_PROMPTS["shared/structured-output"].template;
    expect(promptVariableNames(template)).toEqual(["schema_name"]);
    expect(fillPrompt(template, { schema_name: "fill_row" }))
      .toBe("You must answer by calling the fill_row function exactly once with every required argument. Never answer in prose.");
  });

  test("the default tool description takes no variables", () => {
    const definition = SHARED_PROMPTS["shared/tool-description"];
    expect(promptVariableNames(definition.template)).toEqual([]);
    expect(fillPrompt(definition.template, {})).toBe(definition.template);
  });
});
