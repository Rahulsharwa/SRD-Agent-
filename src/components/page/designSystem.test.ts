/**
 * Keeps one-off styling from creeping back in (see ./README.md, "Design tokens").
 * Scans every .tsx under src/components and src/app for classes that bypass
 * the type scale, the colour roles or the shadow roles. A file listed in an
 * allowance may keep exactly what it is listed for, with the reason beside it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dirname, "..", "..");
const ROOTS = ["components", "app"].map((d) => join(SRC, d));

/** The LinkedIn module keeps its own cn() (plain twMerge) until it is moved over. */
const SKIP_DIRS = ["components/linkedin"];

function tsxFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) tsxFiles(path, out);
    else if (name.endsWith(".tsx")) out.push(path);
  }
  return out;
}

const files = ROOTS.flatMap((root) => tsxFiles(root))
  .map((path) => ({ rel: relative(SRC, path).split("\\").join("/"), text: readFileSync(path, "utf8") }))
  .filter((f) => !SKIP_DIRS.some((d) => f.rel.startsWith(d + "/")));

type Rule = { name: string; pattern: RegExp; allow: Record<string, string> };

const RULES: Rule[] = [
  {
    name: "hand-picked text size (use text-title-*, text-label-*, text-paragraph-*)",
    pattern: /(?<![\w:-])text-(?:\[\d+(?:\.\d+)?(?:px|rem)\]|xs|sm|base|lg|xl|2xl|3xl)(?![\w-])/g,
    allow: {
      "components/brand/Logo.tsx": "wordmark size",
      "components/AppShell.tsx": "wordmark size in the top bar",
      "components/ai/AiBrandIcon.tsx": "glyph drawn inside the icon",
      "components/inbox/NotesTasksClient.tsx": "initials inside a 16px avatar",
      "components/auth/AuthShell.tsx": "sign-in title",
      "components/auth/AuthShowcase.tsx": "illustration on the sign-in page",
    },
  },
  {
    name: "stock Tailwind shadow (use shadow-regular-xs for panels, shadow-regular-md for floating layers)",
    pattern: /(?<![\w:-])shadow-(?:sm|lg|xl|2xl)(?![\w-])/g,
    allow: { "components/brand/Logo.tsx": "the logo tile's own depth" },
  },
  {
    name: "raw palette colour (use the colour roles: text-text-*, bg-bg-*, stroke-*, primary-*, error-*, ...)",
    pattern: /(?<![\w:-])(?:bg|text|border|ring|from|to|via|fill|stroke|divide|outline)-(?:gray|slate|zinc|neutral|stone|indigo|purple|violet|fuchsia|pink|rose|sky|cyan|teal|emerald|lime|amber)-\d{2,3}(?![\w-])/g,
    allow: {
      "components/alignui/avatar.tsx": "the avatar kit's own colour set",
      "components/auth/AuthShowcase.tsx": "illustration on the sign-in page",
    },
  },
  {
    name: "uppercase label (labels are sentence case)",
    pattern: /(?<![\w:-])uppercase(?![\w-])/g,
    allow: {
      "components/alignui/avatar.tsx": "initials",
      "components/alignui/badge.tsx": "the 16px badge size",
    },
  },
  {
    name: "decorative gradient",
    pattern: /bg-gradient-to-|linear-gradient\(|radial-gradient\(/g,
    allow: { "components/auth/AuthShowcase.tsx": "illustration on the sign-in page" },
  },
];

/** Comments describe the rules; only code counts. */
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("design system: no one-off styling", () => {
  for (const rule of RULES) {
    it(rule.name, () => {
      const offenders = files
        .filter((f) => !(f.rel in rule.allow))
        .map((f) => ({ rel: f.rel, hits: [...new Set(stripComments(f.text).match(rule.pattern) ?? [])] }))
        .filter((f) => f.hits.length > 0)
        .map((f) => `${f.rel}: ${f.hits.join(", ")}`);
      assert.deepEqual(offenders, []);
    });
  }

  it("every allowance still matches something (remove stale ones)", () => {
    const stale = RULES.flatMap((rule) =>
      Object.keys(rule.allow).filter((rel) => {
        const file = files.find((f) => f.rel === rel);
        return !file || !new RegExp(rule.pattern.source).test(stripComments(file.text));
      }).map((rel) => `${rule.name}: ${rel}`),
    );
    assert.deepEqual(stale, []);
  });
});
