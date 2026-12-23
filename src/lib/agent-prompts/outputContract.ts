/**
 * Every agent's output contract in one place: legacy agents keep their Zod
 * schemas; V2 agents use the package's Draft-07 schema (ajv) followed by the
 * V2 semantic checks when a trusted record is available.
 */
import { agents, type AgentId } from "./config";
import { draft07Contract, zodContract, type OutputContract } from "./contract";
import { isV2Agent, v2Agents } from "./v2/agents";

export function agentOutputContract(agent: AgentId, check?: (output: unknown) => void): OutputContract<unknown> {
  if (isV2Agent(agent)) return draft07Contract<unknown>(v2Agents[agent].schema as Record<string, unknown>, check);
  const legacy = zodContract<unknown>(agents[agent].schema as never);
  return check ? { ...legacy, parse: (value) => { const parsed = legacy.parse(value); check(parsed); return parsed; } } : legacy;
}
