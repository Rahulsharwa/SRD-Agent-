import { describe, expect, test } from "bun:test";
import { DEFAULT_MODULES, isPathVisible, moduleForPath, normalizeModules } from "./modules";
import { paletteItems, visibleEntries, visibleSections, NAV_FOOTER } from "@/components/nav/navConfig";
import { visibleSettingsNav } from "@/components/settings/settingsNav";

const OFF = DEFAULT_MODULES;
const ON = { linkedin: true, whatsapp: true };

describe("modules", () => {
  test("LinkedIn and WhatsApp are off by default", () => {
    expect(normalizeModules(null)).toEqual({ linkedin: false, whatsapp: false });
    expect(normalizeModules({ linkedin: true, other: true })).toEqual({ linkedin: true, whatsapp: false });
  });
  test("paths belong to their module", () => {
    expect(moduleForPath("/linkedin/campaigns")).toBe("linkedin");
    expect(moduleForPath("/calling/messages")).toBe("whatsapp");
    expect(moduleForPath("/whatsapp/campaigns/new")).toBe("whatsapp");
    expect(moduleForPath("/settings/whatsapp-stations")).toBe("whatsapp");
    expect(moduleForPath("/settings/linkedin-rules")).toBe("linkedin");
    expect(moduleForPath("/linkedinish")).toBeNull();
    expect(moduleForPath("/outreach/campaigns")).toBeNull();
    expect(isPathVisible("/outreach/campaigns", OFF)).toBe(true);
  });
  test("hidden modules leave the sidebar, the footer and ⌘K", () => {
    const ids = visibleSections(OFF).flatMap((s) => s.entries).map((e) => (e.kind === "group" ? e.id : e.href));
    expect(ids).not.toContain("linkedin");
    expect(ids).not.toContain("whatsapp");
    expect(ids).toContain("email");
    expect(visibleEntries(NAV_FOOTER, OFF).some((e) => e.kind === "group" && e.id === "developers")).toBe(false);
    const hrefs = paletteItems(OFF).map((i) => i.href);
    expect(hrefs.some((h) => moduleForPath(h) !== null)).toBe(false);
    expect(hrefs).toContain("/settings/modules");
  });
  test("turned on, everything is back", () => {
    const ids = visibleSections(ON).flatMap((s) => s.entries).map((e) => (e.kind === "group" ? e.id : e.href));
    expect(ids).toContain("linkedin");
    expect(ids).toContain("whatsapp");
    expect(paletteItems(ON).length).toBe(paletteItems().length);
  });
  test("Settings drops the hidden channels' sections", () => {
    const labels = visibleSettingsNav(OFF).flatMap((g) => g.items).map((i) => i.label);
    expect(labels).not.toContain("LinkedIn");
    expect(labels).not.toContain("WhatsApp");
    expect(labels).toContain("Email");
    expect(labels).toContain("Modules");
  });
});
