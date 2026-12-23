/**
 * The one registry of what an agent prompt may reference (client-safe, pure).
 *
 * Three namespaces, never mixed:
 * - **Prompt variables** `{{organization.name}}`: expanded before the model
 *   call, identically for the sandbox and live runs (`buildAgentRequest`).
 *   Canonical names are dotted snake_case; older names stay as aliases.
 * - **V2 expressions** `{{ $now.toISO() }}` and `{{ JSON.stringify($json) }}`:
 *   the only two n8n-style expressions accepted, and only in a V2 user prompt.
 *   Nothing is evaluated — they are matched literally and replaced by the run
 *   time and the curated V2 record.
 * - **Send-time merge tokens** (`{{SIGNATURE}}`, `{{booking_link}}`, a lead's
 *   CSV fields) belong to the email at send time and are left untouched here.
 */

export const PROMPT_VARIABLES = {
  "organization.name": "The organization's approved name",
  current_datetime: "The run time, ISO 8601",
  "campaign.name": "Campaign name",
  "campaign.type": "Corporate Outreach, Event Outreach or Occasion Outreach",
  "campaign.objective": "Campaign objective",
  "campaign.primary_offering": "Primary offering",
  "event.name": "Event name",
  "event.start": "Event start date",
  "event.end": "Event end date",
  "event.location": "Event location",
  "occasion.name": "Occasion name",
  "occasion.date": "Occasion date",
  "lead.first_name": "Lead's first name",
  "lead.full_name": "Lead's full name",
  "lead.company": "Lead's company",
  "lead.designation": "Lead's job title",
  "step.number": "Stage number (0 = first touch, 1–4 = follow-ups)",
} as const;
export type PromptVariable = keyof typeof PROMPT_VARIABLES;

export const PROMPT_VARIABLE_ALIASES: Record<string, PromptVariable> = {
  organization_name: "organization.name",
  first_name: "lead.first_name",
  firstName: "lead.first_name",
};

/** Merge tokens filled when an email is sent, documented so the editor can say so. */
export const SEND_TIME_TOKENS = ["SIGNATURE", "booking_link"] as const;

export const V2_EXPRESSIONS = { now: "$now.toISO()", json: "JSON.stringify($json)" } as const;

const TOKEN = /\{\{\s*([^{}]*?)\s*\}\}/g;
const normalize = (expression: string) => expression.replace(/\s+/g, "");

export type PromptToken = {
  raw: string;
  name: string;
  kind: "variable" | "alias" | "expression" | "merge" | "unknown" | "forbidden";
  canonical?: string;
};

export function inspectPromptTokens(text: string): PromptToken[] {
  const tokens: PromptToken[] = [];
  for (const match of text.matchAll(TOKEN)) {
    if (match.index > 0 && text[match.index - 1] === "\\") continue;
    const name = match[1];
    const compact = normalize(name);
    if (compact === V2_EXPRESSIONS.now || compact === V2_EXPRESSIONS.json) {
      tokens.push({ raw: match[0], name: compact, kind: "expression" });
    } else if (/[$()]|^JSON\b/.test(name)) {
      tokens.push({ raw: match[0], name, kind: "forbidden" });
    } else if (name in PROMPT_VARIABLES) {
      tokens.push({ raw: match[0], name, kind: "variable", canonical: name });
    } else if (name in PROMPT_VARIABLE_ALIASES) {
      tokens.push({ raw: match[0], name, kind: "alias", canonical: PROMPT_VARIABLE_ALIASES[name] });
    } else if ((SEND_TIME_TOKENS as readonly string[]).includes(name)) {
      tokens.push({ raw: match[0], name, kind: "merge" });
    } else {
      tokens.push({ raw: match[0], name, kind: "unknown" });
    }
  }
  return tokens;
}

/**
 * Errors that make a prompt unsavable. Expressions are refused everywhere
 * except a V2 user prompt; any other `{{ $… }}` or code-like text is refused
 * outright, because nothing here evaluates code.
 */
export function promptTokenErrors(text: string, where: { field: "system" | "user"; v2: boolean }) {
  const errors: string[] = [];
  for (const token of inspectPromptTokens(text)) {
    if (token.kind === "forbidden") errors.push(`${token.raw} is not a supported expression.`);
    if (token.kind === "expression" && !(where.field === "user" && where.v2)) {
      errors.push(`${token.raw} is only allowed in a V2 user prompt.`);
    }
  }
  return [...new Set(errors)];
}

/** Advice, never blocking: aliases to update and names nothing fills. */
export function promptTokenWarnings(text: string) {
  const warnings: string[] = [];
  for (const token of inspectPromptTokens(text)) {
    if (token.kind === "alias") warnings.push(`{{${token.name}}} is an older name for {{${token.canonical}}}.`);
    if (token.kind === "unknown") warnings.push(`{{${token.name}}} is not a known variable and is sent as written.`);
  }
  return [...new Set(warnings)];
}

export type PromptValues = Partial<Record<PromptVariable, string>>;

/**
 * Fill variables, aliases and (when given) the two V2 expressions. A token
 * without a value is left exactly as written, as before.
 */
export function expandPromptVariables(text: string, values: PromptValues, expressions?: { now?: string; json?: string }) {
  return text.replace(TOKEN, (raw, name: string, offset: number) => {
    if (offset > 0 && text[offset - 1] === "\\") return raw;
    const compact = normalize(name);
    if (compact === V2_EXPRESSIONS.now && expressions?.now !== undefined) return expressions.now;
    if (compact === V2_EXPRESSIONS.json && expressions?.json !== undefined) return expressions.json;
    const canonical = (name in PROMPT_VARIABLES ? name : PROMPT_VARIABLE_ALIASES[name]) as PromptVariable | undefined;
    const value = canonical ? values[canonical] : undefined;
    return value ?? raw;
  });
}
