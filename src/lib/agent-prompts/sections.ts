/**
 * A system prompt as its sections (pure, client-safe). The editor edits each
 * section on its own; protected sections are read-only there, and for a V2
 * agent the server refuses any change to them (they are the package's text,
 * stripped before a run because the runner connects no tools and enforces
 * the output schema itself).
 */
import { detectPromptFramework, promptFrameworks, type PromptFramework } from "./config";

export type PromptSection = { heading: string; name: string; body: string; protected: boolean };

const sectionName = (heading: string) => heading.replace(/^#\s+(\d+\.\s+)?/, "").trim();

/** Splits at top-level `# ` headings; text before the first heading is a preamble section with no heading. */
export function splitPromptSections(systemPrompt: string, framework: PromptFramework = detectPromptFramework(systemPrompt)): PromptSection[] {
  const protectedNames = new Set<string>(promptFrameworks[framework].protectedSections);
  return systemPrompt.split(/(?=^# )/m).filter((part) => part.length > 0).map((part) => {
    const newline = part.indexOf("\n");
    const first = newline < 0 ? part : part.slice(0, newline);
    if (!first.startsWith("# ")) return { heading: "", name: "", body: part, protected: false };
    const name = sectionName(first.trim());
    return { heading: first, name, body: newline < 0 ? "" : part.slice(newline + 1), protected: protectedNames.has(name) };
  });
}

export function joinPromptSections(sections: PromptSection[]) {
  return sections.map((section) => (section.heading ? `${section.heading}\n${section.body}` : section.body)).join("");
}

/** Names of protected sections whose text differs from the reference prompt's (missing ones included). */
export function changedProtectedSections(systemPrompt: string, reference: string) {
  const framework = detectPromptFramework(reference);
  const expected = splitPromptSections(reference, framework).filter((section) => section.protected);
  const actual = new Map(splitPromptSections(systemPrompt, framework).filter((section) => section.protected).map((section) => [section.name, section.body.trim()]));
  return expected.filter((section) => actual.get(section.name) !== section.body.trim()).map((section) => section.name);
}
