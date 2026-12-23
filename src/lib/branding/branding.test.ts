import { describe, expect, test } from "bun:test";
import {
  brandingCss,
  contrastWithWhite,
  DEFAULT_ICON_URL,
  defaultBranding,
  EMPTY_BRANDING,
  mergeBrandingIntoMetadata,
  parseBrandingInput,
  readBrandingSettings,
  resolveBranding,
  safeHttpsUrl,
  type BrandingSettings,
} from "./branding";
import { DEFAULT_PRODUCT_NAME, productName } from "./product";

const ACME: BrandingSettings = {
  displayName: "Acme Growth",
  faviconUrl: "https://cdn.acme.example/favicon.png",
  primaryColor: "#1f4fd8",
  secondaryColor: "#f59e0b",
  websiteUrl: "https://acme.example/",
  supportEmail: "help@acme.example",
};

describe("product name", () => {
  test("Growth Workspace unless PRODUCT_NAME says otherwise", () => {
    const before = process.env.PRODUCT_NAME;
    try {
      delete process.env.PRODUCT_NAME;
      expect(productName()).toBe(DEFAULT_PRODUCT_NAME);
      expect(DEFAULT_PRODUCT_NAME).toBe("Growth Workspace");
      process.env.PRODUCT_NAME = "  Pipeline Hub ";
      expect(productName()).toBe("Pipeline Hub");
      process.env.PRODUCT_NAME = "x".repeat(61);
      expect(productName()).toBe(DEFAULT_PRODUCT_NAME);
    } finally {
      if (before === undefined) delete process.env.PRODUCT_NAME;
      else process.env.PRODUCT_NAME = before;
    }
  });
});

describe("parseBrandingInput", () => {
  test("accepts a complete, valid set and normalises it", () => {
    const result = parseBrandingInput({ ...ACME, displayName: "  Acme   Growth ", primaryColor: "#1F4FD8" });
    expect(result).toEqual({ ok: true, value: { ...ACME, primaryColor: "#1f4fd8" } });
  });

  test("empty and missing fields are cleared", () => {
    expect(parseBrandingInput({})).toEqual({ ok: true, value: EMPTY_BRANDING });
    expect(parseBrandingInput({ displayName: "  ", websiteUrl: null })).toEqual({ ok: true, value: EMPTY_BRANDING });
  });

  test("refuses what is not a JSON object, and unknown keys (no silent drops, no other metadata keys)", () => {
    expect(parseBrandingInput(null).ok).toBe(false);
    expect(parseBrandingInput([]).ok).toBe(false);
    const injected = parseBrandingInput({ displayName: "x", initial: true });
    expect(injected.ok).toBe(false);
    if (!injected.ok) expect(injected.errors.form).toContain("initial");
  });

  test("each field is checked", () => {
    const result = parseBrandingInput({
      displayName: "x".repeat(61),
      faviconUrl: "javascript:alert(1)",
      primaryColor: "#ffff00",
      secondaryColor: "blue",
      websiteUrl: "http://acme.example",
      supportEmail: "not an email",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors).sort()).toEqual(["displayName", "faviconUrl", "primaryColor", "secondaryColor", "supportEmail", "websiteUrl"]);
  });

  test("a primary colour must carry white button text (WCAG AA)", () => {
    expect(contrastWithWhite("#000000")).toBeCloseTo(21, 0);
    expect(contrastWithWhite("#ffffff")).toBeCloseTo(1, 5);
    expect(parseBrandingInput({ primaryColor: "#335cff" }).ok).toBe(true);
    expect(parseBrandingInput({ primaryColor: "#7aa2ff" }).ok).toBe(false);
    // The secondary colour has no text on it, so any colour goes.
    expect(parseBrandingInput({ secondaryColor: "#fde68a" }).ok).toBe(true);
  });

  test("control characters are refused in the name", () => {
    expect(parseBrandingInput({ displayName: "Acme\u0000" }).ok).toBe(false);
  });
});

describe("safeHttpsUrl", () => {
  test("https only, no credentials", () => {
    expect(safeHttpsUrl("https://acme.example/logo.png")).toBe("https://acme.example/logo.png");
    expect(safeHttpsUrl("http://acme.example/logo.png")).toBeNull();
    expect(safeHttpsUrl("data:image/svg+xml,<svg/>")).toBeNull();
    expect(safeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpsUrl("https://user:pw@acme.example/logo.png")).toBeNull();
    expect(safeHttpsUrl("/relative.png")).toBeNull();
    expect(safeHttpsUrl(42)).toBeNull();
  });
});

describe("metadata", () => {
  test("saving branding keeps every other key, the operator flag above all", () => {
    const merged = mergeBrandingIntoMetadata(JSON.stringify({ initial: true, other: { a: 1 } }), ACME);
    expect(JSON.parse(merged)).toEqual({ initial: true, other: { a: 1 }, branding: ACME });
  });

  test("clearing every field removes the branding key and keeps the rest", () => {
    const merged = mergeBrandingIntoMetadata(JSON.stringify({ initial: true, branding: ACME }), EMPTY_BRANDING);
    expect(JSON.parse(merged)).toEqual({ initial: true });
  });

  test("only set fields are stored", () => {
    const merged = mergeBrandingIntoMetadata(null, { ...EMPTY_BRANDING, displayName: "Acme" });
    expect(JSON.parse(merged)).toEqual({ branding: { displayName: "Acme" } });
  });

  test("metadata that is not a JSON object is never overwritten", () => {
    expect(() => mergeBrandingIntoMetadata("not json", ACME)).toThrow();
    expect(() => mergeBrandingIntoMetadata("[1,2]", ACME)).toThrow();
    expect(() => mergeBrandingIntoMetadata('"text"', ACME)).toThrow();
  });

  test("reading re-checks every stored field; anything unreadable counts as unset", () => {
    expect(readBrandingSettings(null)).toEqual(EMPTY_BRANDING);
    expect(readBrandingSettings("garbage")).toEqual(EMPTY_BRANDING);
    expect(readBrandingSettings(JSON.stringify({ initial: true }))).toEqual(EMPTY_BRANDING);
    const tampered = JSON.stringify({ branding: { ...ACME, primaryColor: "red;}body{display:none", websiteUrl: "javascript:x" } });
    expect(readBrandingSettings(tampered)).toEqual({ ...ACME, primaryColor: null, websiteUrl: null });
    expect(readBrandingSettings(mergeBrandingIntoMetadata(null, ACME))).toEqual(ACME);
  });
});

describe("resolveBranding", () => {
  test("no organization, or one that set nothing, gets the neutral default", () => {
    expect(resolveBranding(null, "Growth Workspace")).toEqual(defaultBranding("Growth Workspace"));
    const plain = resolveBranding({ logo: null, metadata: JSON.stringify({ initial: true }) }, "Growth Workspace");
    expect(plain).toEqual(defaultBranding("Growth Workspace"));
    expect(plain.custom).toBe(false);
    expect(plain.faviconUrl).toBe(DEFAULT_ICON_URL);
  });

  test("an organization's own branding over the default", () => {
    const branding = resolveBranding({ logo: "https://cdn.acme.example/logo.svg", metadata: mergeBrandingIntoMetadata(null, ACME) }, "Growth Workspace");
    expect(branding).toEqual({
      name: "Acme Growth",
      logoUrl: "https://cdn.acme.example/logo.svg",
      faviconUrl: "https://cdn.acme.example/favicon.png",
      primaryColor: "#1f4fd8",
      secondaryColor: "#f59e0b",
      websiteUrl: "https://acme.example/",
      supportEmail: "help@acme.example",
      custom: true,
    });
  });

  test("the logo stands in for a missing favicon; a non-https logo is ignored", () => {
    expect(resolveBranding({ logo: "https://cdn.acme.example/logo.svg", metadata: null }, "G").faviconUrl).toBe("https://cdn.acme.example/logo.svg");
    const unsafe = resolveBranding({ logo: "javascript:alert(1)", metadata: null }, "G");
    expect(unsafe.logoUrl).toBeNull();
    expect(unsafe.faviconUrl).toBe(DEFAULT_ICON_URL);
  });

  test("two organizations resolve independently (no shared state)", () => {
    const a = resolveBranding({ logo: null, metadata: mergeBrandingIntoMetadata(null, ACME) }, "G");
    const b = resolveBranding({ logo: null, metadata: mergeBrandingIntoMetadata(null, { ...EMPTY_BRANDING, displayName: "Beta" }) }, "G");
    expect(a.name).toBe("Acme Growth");
    expect(b.name).toBe("Beta");
    expect(b.primaryColor).toBeNull();
    expect(b.supportEmail).toBeNull();
  });
});

describe("brandingCss", () => {
  test("nothing without colours", () => {
    expect(brandingCss({ primaryColor: null, secondaryColor: null })).toBe("");
  });

  test("points the primary tokens at the colour in light and dark", () => {
    const css = brandingCss({ primaryColor: "#1f4fd8", secondaryColor: "#f59e0b" });
    expect(css).toContain("html:root{--color-primary-base:#1f4fd8");
    expect(css).toContain("--color-brand-secondary:#f59e0b");
    expect(css).toContain('@media (prefers-color-scheme: dark){html:root:not([data-theme="light"]):not(.light){');
    expect(css).toContain("html .dark,html.dark{");
    // Balanced braces: the media block is closed.
    expect(css.split("{").length).toBe(css.split("}").length);
  });

  test("an invalid value never reaches the style sheet", () => {
    expect(brandingCss({ primaryColor: "red;}body{display:none", secondaryColor: "</style>" })).toBe("");
  });
});
