/**
 * Rewrites the prompt blocks of docs/baserow-cloud/kuma-prompts.md from the
 * blueprints (src/lib/baserow/blueprints/). Run after changing a blueprint:
 *
 *   bun run scripts/generate-kuma-prompts.ts          # rewrite the doc
 *   bun run scripts/generate-kuma-prompts.ts --check  # exit 1 if it differs
 *
 * The doc's first five ```text blocks are, in order: Access, Leads & CRM,
 * Campaigns & Analytics, Social approval fields, Social Dispatches. The
 * sixth (the template for a future workspace) is hand-written and left alone.
 * No database, no network.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { generatedPromptBlocks, replacePromptBlocks } from "../src/lib/baserow/blueprints/doc";

const path = "docs/baserow-cloud/kuma-prompts.md";
const current = readFileSync(path, "utf8");
const next = replacePromptBlocks(current, generatedPromptBlocks());

if (process.argv.includes("--check")) {
  if (next !== current) {
    console.error(`${path} is out of date: run bun run scripts/generate-kuma-prompts.ts`);
    process.exit(1);
  }
  console.log(`${path} matches the blueprints.`);
} else {
  writeFileSync(path, next);
  console.log(next === current ? `${path} already matched.` : `${path} rewritten from the blueprints.`);
}
