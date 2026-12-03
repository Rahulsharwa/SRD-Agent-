import { z } from "zod";

export const AGENTS = [
  { id: "first-outreach", name: "First Email Outreach", description: "Turn prospect and company research into a first-contact email." },
  { id: "follow-up", name: "Follow-up", description: "Draft a follow-up using the outreach history and recent lead activity." },
  { id: "reply-management", name: "Reply Management", description: "Classify an incoming reply and prepare a response for review." },
] as const;

export type AgentId = typeof AGENTS[number]["id"];
export const agentIdSchema = z.enum(["first-outreach", "follow-up", "reply-management"]);

export const NODE_KINDS = ["input", "research", "condition", "system-prompt", "user-prompt", "model", "output", "approval"] as const;
export type NodeKind = typeof NODE_KINDS[number];
export const NODE_LABELS: Record<NodeKind, string> = {
  input: "Input", research: "Research", condition: "Condition", "system-prompt": "System prompt",
  "user-prompt": "User prompt", model: "AI model", output: "Output", approval: "Approval",
};

export const VARIABLES = [
  "lead_name", "company_name", "job_title", "industry", "company_website", "company_research",
  "prospect_research", "previous_email", "email_history", "lead_activity", "incoming_reply",
  "reply_category", "campaign_context",
] as const;

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const variable = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);

const nodeSchema = z.object({
  id: identifier,
  kind: z.enum(NODE_KINDS),
  position: z.object({ x: z.number().min(-50_000).max(50_000), y: z.number().min(-50_000).max(50_000) }),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(1_500),
  prompt: z.string().max(15_000),
  model: z.string().max(160),
  temperature: z.number().min(0).max(2),
  variables: z.array(variable).max(40),
  settings: z.string().max(6_000),
  output: z.string().max(2_000),
});

const edgeSchema = z.object({
  id: identifier, source: identifier, target: identifier,
  sourceHandle: z.enum(["right", "bottom", "left-output"]).optional(),
  targetHandle: z.enum(["left", "top", "right-input"]).optional(),
});

export const graphSchema = z.object({
  name: z.string().trim().min(1).max(120),
  nodes: z.array(nodeSchema).max(60),
  edges: z.array(edgeSchema).max(180),
}).superRefine(({ nodes, edges }, ctx) => {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const edgeIds = new Set(edges.map((edge) => edge.id));
  const pairs = new Set(edges.map((edge) => `${edge.source}:${edge.target}`));
  if (nodeIds.size !== nodes.length || edgeIds.size !== edges.length || pairs.size !== edges.length) {
    ctx.addIssue({ code: "custom", message: "Node and connection IDs must be unique." });
  }
  if (edges.some(({ source, target }) => source === target || !nodeIds.has(source) || !nodeIds.has(target))) {
    ctx.addIssue({ code: "custom", message: "Connections must link two different nodes in this workflow." });
  }
});

export const revisionStatus = z.enum(["draft", "published"]);
export const saveWorkflowSchema = z.object({
  graph: graphSchema,
  status: revisionStatus,
  baseVersion: z.number().int().min(0).max(2_000_000_000),
}).superRefine(({ graph, status }, ctx) => {
  if (status === "published" && !graph.nodes.length) {
    ctx.addIssue({ code: "custom", message: "Add at least one node before publishing a workflow." });
  }
});

export type WorkflowGraph = z.infer<typeof graphSchema>;
export type WorkflowNode = z.infer<typeof nodeSchema>;
export type WorkflowEdge = z.infer<typeof edgeSchema>;
export type WorkflowStatus = z.infer<typeof revisionStatus>;
export type WorkflowRevision = { version: number; status: WorkflowStatus; createdAt: string | null };
export type WorkflowDocument = WorkflowRevision & {
  graph: WorkflowGraph;
  publishedVersion: number | null;
  history: WorkflowRevision[];
};

export function workflowNode(kind: NodeKind, id: string, position: WorkflowNode["position"]): WorkflowNode {
  return {
    id, kind, position, name: NODE_LABELS[kind], description: "", prompt: "",
    model: "", temperature: 0.4, variables: [], settings: "", output: "",
  };
}
