import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { DOCS_PAGES, docsPageUrl, helpLinks } from "./support";

const DOCS = join(import.meta.dir, "../../docs");

/** Mintlify's heading anchor: lower case, punctuation dropped, spaces to hyphens. */
function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

describe("DOCS_PAGES", () => {
  const navigation = readFileSync(join(DOCS, "docs.json"), "utf8");

  for (const entry of DOCS_PAGES) {
    test(`${entry} is a published docs page`, () => {
      const [page, anchor] = entry.split("#");
      const file = join(DOCS, `${page}.mdx`);
      expect(existsSync(file)).toBe(true);
      // Only pages in docs.json's navigation are served.
      expect(navigation).toContain(`"${page}"`);
      if (anchor) {
        const headings = [...readFileSync(file, "utf8").matchAll(/^#{2,4}\s+(.+?)\s*$/gm)].map((match) => slug(match[1]));
        expect(headings).toContain(anchor);
      }
    });
  }

  test("docsPageUrl joins the docs site and the page", () => {
    expect(docsPageUrl("email/connect#add-a-mailbox", "https://docs.example.test")).toBe("https://docs.example.test/email/connect#add-a-mailbox");
  });

  test("docsPageUrl is undefined without a docs site, so the link is not shown", () => {
    expect(docsPageUrl("email/connect#add-a-mailbox", undefined)).toBeUndefined();
  });
});

describe("helpLinks", () => {
  test("lists only what is configured: docs site, then the organization's website and support email", () => {
    expect(helpLinks({ websiteUrl: null, supportEmail: null }, undefined)).toEqual([]);
    expect(helpLinks({ websiteUrl: "https://acme.example/", supportEmail: "help@acme.example" }, "https://docs.example.test")).toEqual([
      { kind: "docs", label: "Documentation", href: "https://docs.example.test" },
      { kind: "website", label: "Website", href: "https://acme.example/" },
      { kind: "support", label: "Contact support", href: "mailto:help@acme.example" },
    ]);
  });

  test("names no vendor", () => {
    const hrefs = helpLinks({ websiteUrl: null, supportEmail: null }, undefined).map((l) => l.href).join(" ");
    expect(hrefs).not.toMatch(/agentsdr|kandid|github\.com/i);
  });
});
