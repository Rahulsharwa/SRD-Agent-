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

export function draft07Contract<T>(schema: Record<string, unknown>, check?: (value: T) => void): OutputContract<T> {
  const validate = ajv.compile(schema);
  return {
    jsonSchema: toolParameters(schema),
    parse(value) {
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
