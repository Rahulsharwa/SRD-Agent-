import type { Blueprint, BlueprintField, BlueprintTable } from "./types";

/**
 * Kuma prompts (Baserow's AI assistant) generated from the blueprints, so the
 * prompt a person pastes and the structure AgentSDR checks are one source.
 * docs/baserow-cloud/kuma-prompts.md holds the same text; a test keeps them
 * equal. Client-safe.
 */

export type KumaPrompt = { title: string; text: string };

const WIDTH = 78;

/** Word-wraps one paragraph at 78 columns. */
export function wrap(paragraph: string, width = WIDTH): string {
  const lines: string[] = [];
  let line = "";
  for (const word of paragraph.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

/** How a field's type reads in a prompt ("number (no decimals)", "link to table \"Leads\""). */
export function typePhrase(field: BlueprintField): string {
  const phrase = (() => {
    switch (field.kind) {
      case "text": return "single line text";
      case "long_text": return "long text";
      case "email": return "email";
      case "url": return "URL";
      case "phone": return "phone number";
      case "number": return field.decimals ? `number with ${field.decimals} decimals` : "number (no decimals)";
      case "boolean": return "boolean";
      case "date": return "date";
      case "datetime": return "date with time";
      case "single_select": return `single select with options ${(field.options ?? []).join(", ")}`;
      case "multiple_select": return field.options?.length ? `multiple select with options ${field.options.join(", ")}` : "multiple select with no options yet";
      case "link": return `link to table "${field.link?.table}"`;
      case "created_on": return "created on (date and time)";
      case "last_modified": return "last modified (date and time)";
    }
  })();
  return field.note ? `${phrase} (${field.note})` : phrase;
}

const fieldLines = (fields: readonly BlueprintField[]) => fields.map((f) => `- ${f.name}: ${typePhrase(f)}`).join("\n");

function tableBlock(table: BlueprintTable): string {
  return [`Table "${table.name}":`, ...(table.note ? [`(${table.note})`] : []), fieldLines(table.fields)].join("\n");
}

const hasLinks = (tables: readonly BlueprintTable[]) => tables.some((t) => t.fields.some((f) => f.kind === "link"));

/** The prompt(s) for one workspace: one for a whole database, or one per table for Social's existing database. */
export function kumaPrompts(blueprint: Blueprint): KumaPrompt[] {
  if (!blueprint.databaseName) return socialPrompts(blueprint);
  const intro = [
    `Create a database named "${blueprint.databaseName}" in this workspace with the tables below.`,
    "Use the table and field names exactly as written (same capitals and spaces), exactly the field types and select options given, no extra fields, no extra options and no sample rows.",
    "The first field listed is the primary field.",
    ...(blueprint.promptNotes ?? []),
    ...(hasLinks(blueprint.tables)
      ? [`Create the tables in this order: ${blueprint.tables.map((t) => `"${t.name}"`).join(", ")}, so the links can be made.`]
      : []),
  ].join(" ");
  return [{
    title: `Workspace "${blueprint.workspaceName}"`,
    text: [wrap(intro), ...blueprint.tables.map(tableBlock)].join("\n\n"),
  }];
}

function socialPrompts(blueprint: Blueprint): KumaPrompt[] {
  const content = blueprint.tables.find((t) => t.extendOnly);
  return blueprint.tables.map((table) => table.extendOnly
    ? {
      title: `Approval fields in "${table.name}"`,
      text: `${wrap(`In the table "${table.name}", add these fields and change nothing else (no renames, no extra fields, no sample rows):`)}\n${fieldLines(table.fields)}`,
    }
    : {
      title: `Optional "${table.name}" table`,
      text: `${wrap(`Create a table named "${table.name}" in the same database as "${content?.name}". Use the field names exactly as written, no extra fields, no sample rows. The first field listed is the primary field.`)}\n${fieldLines(table.fields)}`,
    });
}
