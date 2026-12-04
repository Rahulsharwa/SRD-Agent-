import { describe, expect, test } from "bun:test";
import { activeHref, activeHrefFrom, allLinks, paletteItems } from "./navConfig";
import { SETTINGS_HOME } from "@/components/settings/settingsNav";

describe("sidebar active item", () => {
  test("a record opened directly lights Action required, not Leads", () => {
    expect(activeHref("/crm/records/abc")).toBe("/crm/actions");
    expect(activeHrefFrom("/crm/records/abc", undefined)).toBe("/crm/actions");
  });
  test("a record keeps the section it was opened from", () => {
    expect(activeHrefFrom("/crm/records/abc", "/crm/actions")).toBe("/crm/actions");
    expect(activeHrefFrom("/crm/records/abc", "/leads")).toBe("/leads");
    expect(activeHrefFrom("/crm/records/abc", "/crm/pipeline")).toBe("/crm/pipeline");
  });
  test("other pages light their own item whatever came before", () => {
    expect(activeHrefFrom("/leads", "/crm/actions")).toBe("/leads");
    expect(activeHrefFrom("/crm/actions", "/leads")).toBe("/crm/actions");
  });
});

describe("legacy prospecting and preview modules", () => {
  test("prospecting is out of the sidebar but its pages light Settings", () => {
    expect(allLinks().some((l) => l.href === "/domains" || l.href === "/campaigns")).toBe(false);
    expect(activeHref("/domains")).toBe(SETTINGS_HOME);
    expect(activeHref("/campaigns/abc")).toBe(SETTINGS_HOME);
    expect(activeHref("/outreach/campaigns")).toBe("/outreach/campaigns");
  });
  test("⌘K still reaches prospecting through Settings → Legacy", () => {
    const hrefs = paletteItems().filter((i) => i.keywords === "Legacy").map((i) => i.href);
    expect(hrefs).toEqual(["/domains", "/campaigns"]);
  });
  test("discovery campaigns and saved-search previews have independent navigation", () => {
    expect(allLinks().find((l) => l.href === "/lead-discovery")?.tag).toBeUndefined();
    expect(allLinks().find((l) => l.href === "/lead-discovery/saved-searches")?.tag).toBe("Preview");
    expect(activeHref("/lead-discovery/campaigns/example")).toBe("/lead-discovery/campaigns");
  });
});
