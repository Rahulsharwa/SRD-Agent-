/**
 * The V2.0 sales technique register (01–33), read from the approved prompts'
 * §5 so the code can never drift from what the agents were told.
 */
import { V2_PROMPTS } from "./package.generated";

export type Technique = { id: string; name: string; rule: string };

export function parseTechniqueRegister(systemPrompt: string): Technique[] {
  const start = systemPrompt.indexOf("# 5. Sales Technique Framework");
  const end = systemPrompt.indexOf("# 6. ", start);
  if (start < 0 || end < 0) return [];
  return systemPrompt.slice(start, end).split("\n").flatMap((line) => {
    const match = /^(\d{2}) \| ([^|]+?) \| (.+)$/.exec(line.trim());
    return match ? [{ id: match[1], name: match[2], rule: match[3] }] : [];
  });
}

export const TECHNIQUES: readonly Technique[] = parseTechniqueRegister(V2_PROMPTS["01"].systemPrompt);
export const TECHNIQUE_BY_ID: ReadonlyMap<string, Technique> = new Map(TECHNIQUES.map((technique) => [technique.id, technique]));

/** Applied to a decision or route rather than to wording: no email excerpt. */
export const ROUTING_TECHNIQUES: ReadonlySet<string> = new Set(["23", "24", "28", "33"]);

/** Names are compared case-insensitively; the package's own fixtures vary in case. */
export function techniqueNameMatches(id: string, name: string) {
  return TECHNIQUE_BY_ID.get(id)?.name.toLowerCase() === name.trim().toLowerCase();
}
