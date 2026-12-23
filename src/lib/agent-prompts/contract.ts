/**
 * What an agent must return: the JSON Schema shown to the model, and the
 * check its answer must pass. Zod schemas keep their own path; the V2.0
 * package's Draft-07 schemas are validated by ajv exactly as written.
 */
import Ajv from "ajv";
import { z } from "zod";

export type OutputContract<T> = {
  /** Sent as the tool's parameters. */
  jsonSchema: Record<string, unknown>;
  /** Throws a readable error unless the value satisfies the contract. */
  parse: (value: unknown) => T;
};

export class OutputContractError extends Error {
  constructor(message: string, readonly issues: string[]) { super(message); }
}

export function zodContract<T>(schema: z.ZodType<T>): OutputContract<T> {
  return { jsonSchema: z.toJSONSchema(schema) as Record<string, unknown>, parse: (value) => schema.parse(value) };
}

const ajv = new Ajv({ allErrors: true, jsonPointers: true });

/** Keys that describe a schema document rather than the tool's arguments. */
function toolParameters(schema: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "$schema" && key !== "title"));
}

type SchemaNode = { enum?: unknown[]; properties?: Record<string, SchemaNode>; items?: SchemaNode | SchemaNode[]; anyOf?: SchemaNode[]; oneOf?: SchemaNode[]; allOf?: SchemaNode[] };

const loose = (value: unknown) => String(value).toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The enum member a near-miss stands for, or the value unchanged: "01" or
 * "Agent 01" for 1, "research gap selling" for "Research-Gap Selling". Only
 * an unambiguous match is taken; anything else still fails validation.
 */
function enumMember(allowed: unknown[], value: unknown): unknown {
  if (allowed.some((member) => member === value) || value === null || typeof value === "object") return value;
  const numbers = allowed.filter((member): member is number => typeof member === "number");
  if (typeof value === "string" && numbers.length) {
    const digits = value.match(/\d+/g);
    if (digits?.length === 1 && numbers.includes(Number(digits[0]))) return Number(digits[0]);
  }
  const matches = allowed.filter((member) => typeof member === "string" && loose(member) === loose(value));
  return matches.length === 1 ? matches[0] : value;
}

/** Puts near-miss enum values right, in place, wherever the schema names an enum. */
export function coerceEnums(schema: SchemaNode, value: unknown): unknown {
  let next = schema.enum ? enumMember(schema.enum, value) : value;
  for (const branch of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) next = coerceEnums(branch, next);
  if (next && typeof next === "object") {
    if (Array.isArray(next)) {
      next.forEach((item, index) => {
        const itemSchema = Array.isArray(schema.items) ? schema.items[index] : schema.items;
        if (itemSchema) next = Object.assign(next as unknown[], { [index]: coerceEnums(itemSchema, item) });
      });
    } else if (schema.properties) {
      const record = next as Record<string, unknown>;
      for (const [key, child] of Object.entries(schema.properties)) {
        if (key in record) record[key] = coerceEnums(child, record[key]);
      }
    }
  }
  return next;
}

export function draft07Contract<T>(schema: Record<string, unknown>, check?: (value: T) => void): OutputContract<T> {
  const validate = ajv.compile(schema);
  return {
    jsonSchema: toolParameters(schema),
    parse(input) {
      const value = coerceEnums(schema as SchemaNode, input);
      if (!validate(value)) {
        // The retry is told what would pass: an enum names its values, since a
        // model that ignores the tool schema has no other way to learn them.
        const issues = (validate.errors ?? []).map((error) => {
          const allowed = (error.params as { allowedValues?: unknown[] }).allowedValues;
          const message = allowed ? `must be one of ${allowed.map((value) => JSON.stringify(value)).join(", ")}` : error.message ?? "is invalid";
          return `${error.dataPath || "/"} ${message}`;
        });
        throw new OutputContractError(`Output does not match the schema: ${issues.slice(0, 5).join("; ")}`, issues);
      }
      check?.(value as T);
      return value as T;
    },
  };
}
