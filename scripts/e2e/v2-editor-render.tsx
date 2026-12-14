/**
 * Phase 5: renders the V2 prompt editor's client pieces to HTML (no browser,
 * no database). Run WITHOUT the react-server condition, which has no client
 * React:  bun run scripts/e2e/v2-editor-render.tsx
 */
import { renderToStaticMarkup } from "react-dom/server";
import { v2PackagePrompt } from "@/lib/agent-prompts/v2/agents";
import { splitPromptSections } from "@/lib/agent-prompts/sections";
import { PromptChecks, RequestView, SectionEditor, TokenChips, V2Pipeline, ValidationView } from "@/components/settings/V2PromptTools";

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}

const prompt = v2PackagePrompt("v2FirstTouch", "Northwind");
const editor = renderToStaticMarkup(<SectionEditor value={prompt.systemPrompt} onChange={() => undefined} disabled={false} />);
const editable = splitPromptSections(prompt.systemPrompt).filter((section) => !section.protected).length;
check("one textarea per editable section", editor.match(/<textarea/g)?.length === editable, editor.match(/<textarea/g)?.length);
check("exactly the two protected sections are locked", editor.match(/Fixed by the platform/g)?.length === 2);
check("variables can be inserted", editor.includes("{{organization.name}}") && editor.includes("{{lead.first_name}}"));

check("the package prompt passes the live checks", renderToStaticMarkup(<PromptChecks systemPrompt={prompt.systemPrompt} userPrompt={prompt.userPrompt} />).includes("check out"));
check("an expression in the system prompt is flagged",
  renderToStaticMarkup(<PromptChecks systemPrompt={`${prompt.systemPrompt}\n{{ $now.toISO() }}`} userPrompt={prompt.userPrompt} />).includes("only allowed in a V2 user prompt"));

const chips = renderToStaticMarkup(<TokenChips text="{{lead.first_name}} {{first_name}} {{nope}} {{ JSON.stringify($json) }}" />);
check("tokens are labelled by what fills them", ["variable", "alias", "unknown", "expression"].every((kind) => chips.includes(`title="${kind}"`)), chips);

const pipeline = renderToStaticMarkup(<V2Pipeline current="v2FollowUp" steps={[
  { agent: "v2Research", label: "V2 Research", published: 2 }, { agent: "v2FollowUp", label: "V2 Follow-up", published: null }]} />);
check("the pipeline marks the current agent and published versions", pipeline.includes("Published v2") && pipeline.includes("Not published") && pipeline.includes('aria-current="step"'));

const request = renderToStaticMarkup(<RequestView request={{ framework: "v2-10", editableInstructions: "abc", userPrompt: "def",
  routes: [{ route: "primary", model: "m/a", promptTokens: 9000, contextTokens: 8000, fits: false }] }} />);
check("a route that does not fit is shown as such", request.includes("does not fit") && request.includes("text-error-base"));
const validation = renderToStaticMarkup(<ValidationView label="Event (IMTEX)" validation={{ ok: false, errors: ["Sequence must be 0."], warnings: [] }} />);
check("validation problems are listed", validation.includes("Sequence must be 0.") && validation.includes("Event (IMTEX)"));

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
