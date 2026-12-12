import { BLUEPRINTS } from "./index";
import { kumaPrompts } from "./kuma";

/** The prompt blocks of docs/baserow-cloud/kuma-prompts.md, in the doc's order. */
export function generatedPromptBlocks(): string[] {
  return [BLUEPRINTS.access, BLUEPRINTS.leads_crm, BLUEPRINTS.campaigns, BLUEPRINTS.social].flatMap((b) => kumaPrompts(b).map((p) => p.text));
}

/** Replaces the first `blocks.length` ```text blocks of `doc`; the rest stay as written. */
export function replacePromptBlocks(doc: string, blocks: string[]): string {
  let index = 0;
  return doc.replace(/```text\n[\s\S]*?\n```/g, (match) => (index < blocks.length ? `\`\`\`text\n${blocks[index++]}\n\`\`\`` : match));
}

/** The doc's prompt blocks as written. */
export function documentedPromptBlocks(doc: string): string[] {
  return [...doc.matchAll(/```text\n([\s\S]*?)\n```/g)].map((m) => m[1]);
}
