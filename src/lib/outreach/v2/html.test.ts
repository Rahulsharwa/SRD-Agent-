import { describe, expect, test } from "bun:test";
import { renderV2EmailHtml, v2Bullets } from "./html";

describe("bullets as models write them", () => {
  test("• bullets after a lead-in line count and render as a list", () => {
    const body = "Dear Sam,\n\nWe help through:\n• One\n• Two\n\nThanks";
    expect(v2Bullets(body)).toEqual(["One", "Two"]);
    expect(renderV2EmailHtml(body)).toContain("We help through:</td></tr><tr>");
    expect(renderV2EmailHtml(body)).toContain("<li>One</li><li>Two</li>");
  });
});
