import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// Signal design system: colours come from tokens (bg-bg-weak-50,
// text-text-sub-600, text-ai-base, …), never from the raw Tailwind palette
// or hex classes, which skip dark mode and drift from the system
// (src/components/page/README.md, "Type and colour").
const UTILITY = "(bg|text|border|ring|from|via|to|fill|stroke|outline|divide|placeholder|decoration|accent|caret)";
const PALETTE = "(slate|gray|zinc|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)";
const RAW = String.raw`(^|[\s:"'!(])-?${UTILITY}-${PALETTE}-[0-9]{2,3}\b`;
const HEX = String.raw`${UTILITY}-\[#[0-9a-fA-F]{3,8}\]`;
const TOKEN_MESSAGE = "Use a Signal design token (bg-bg-*, text-text-*, stroke-*, <status>-base/light/lighter, ai-*) instead of a raw palette or hex colour.";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
  {
    files: ["src/**/*.{ts,tsx}"],
    // AlignUI's own primitives define the tokens' look.
    ignores: ["src/components/alignui/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: `Literal[value=/${RAW}/]`, message: TOKEN_MESSAGE },
        { selector: `TemplateElement[value.raw=/${RAW}/]`, message: TOKEN_MESSAGE },
        { selector: `Literal[value=/${HEX}/]`, message: TOKEN_MESSAGE },
        { selector: `TemplateElement[value.raw=/${HEX}/]`, message: TOKEN_MESSAGE },
      ],
    },
  },
  {
    // scripts/*.js are the historical CommonJS migrations, run with plain
    // `node`. They are the record of how the schema was built and are not
    // rewritten; new scripts are TypeScript (see CLAUDE.md).
    files: ["scripts/**/*.js"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
]);

export default eslintConfig;
