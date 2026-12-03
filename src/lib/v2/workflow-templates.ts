import "server-only";

import { AGENTS, workflowNode, type AgentId, type NodeKind, type WorkflowGraph, type WorkflowNode } from "./workflow";

type TemplateNode = [NodeKind, string, Partial<Pick<WorkflowNode, "description" | "prompt" | "settings" | "output" | "variables">>?];

const templates: Record<AgentId, TemplateNode[]> = {
  "first-outreach": [
    ["input", "Lead input", { variables: ["lead_name", "company_name", "job_title", "industry", "company_website"] }],
    ["research", "Company research", { output: "company_research", description: "Summarize relevant, sourced company context." }],
    ["research", "Prospect research", { output: "prospect_research", description: "Identify professional context relevant to the email." }],
    ["system-prompt", "System prompt", { prompt: "Write concise first-contact B2B email drafts. Use only the supplied facts. If the evidence is thin, leave personalization out. End with one low-friction question." }],
    ["user-prompt", "User prompt", { prompt: "Draft an initial email to {{lead_name}}, {{job_title}} at {{company_name}}. Use {{company_research}} and {{prospect_research}} when relevant. Return a subject and email body.", variables: ["lead_name", "job_title", "company_name", "company_research", "prospect_research"] }],
    ["model", "AI model"],
    ["output", "Email draft", { output: "subject, body" }],
    ["approval", "Human approval", { settings: "Require an owner or reviewer to approve the draft." }],
  ],
  "follow-up": [
    ["input", "Campaign context", { variables: ["campaign_context", "lead_name", "company_name"] }],
    ["input", "Previous email history", { variables: ["previous_email", "email_history"] }],
    ["input", "Lead activity", { variables: ["lead_activity"] }],
    ["condition", "Follow-up conditions", { settings: "Wait at least 3 business days. Skip if the lead replied, opted out, or booked a meeting.", description: "Set the waiting period and the conditions that determine eligibility." }],
    ["system-prompt", "System prompt", { prompt: "Write a concise follow-up that adds one useful point. Acknowledge the existing thread without assuming it was read. Respect opt-outs and avoid repeating the first email." }],
    ["user-prompt", "User prompt", { prompt: "Write a short follow-up for {{lead_name}} using {{previous_email}}, {{email_history}} and {{lead_activity}}. Match the thread's tone and end with one simple question.", variables: ["lead_name", "previous_email", "email_history", "lead_activity"] }],
    ["model", "AI model"],
    ["output", "Follow-up draft", { output: "subject, body, rationale" }],
    ["approval", "Human approval", { settings: "Require a reviewer to approve delivery." }],
  ],
  "reply-management": [
    ["input", "Incoming reply", { variables: ["incoming_reply", "lead_name"] }],
    ["input", "Conversation history", { variables: ["email_history"] }],
    ["condition", "Intent classification", { settings: "Classify the reply based on explicit intent. Escalate ambiguity to a human reviewer." }],
    ["condition", "Reply category", { settings: "Interested, objection, referral, out of office, unsubscribe, or unclear.", output: "reply_category" }],
    ["system-prompt", "System prompt", { prompt: "Draft a helpful response grounded in the thread. Respect opt-outs. Do not promise prices, terms, or outcomes that are absent from the supplied context." }],
    ["user-prompt", "User prompt", { prompt: "Review {{incoming_reply}} with {{email_history}}. Use {{reply_category}} to draft a response to {{lead_name}} and flag any uncertainty for the reviewer.", variables: ["incoming_reply", "email_history", "reply_category", "lead_name"] }],
    ["model", "AI model"],
    ["output", "Draft response", { output: "body, reply category, reviewer notes" }],
    ["approval", "Human approval", { settings: "Require review before any response or CRM action." }],
    ["output", "CRM action", { settings: "Propose the appropriate pipeline or suppression update for review.", output: "record update proposal" }],
  ],
};

export function starterWorkflow(agent: AgentId): WorkflowGraph {
  const nodes = templates[agent].map(([kind, name, config], index) => {
    const row = Math.floor(index / 3);
    const column = row % 2 ? 2 - index % 3 : index % 3;
    const position = { x: column * 188, y: row * 110 };
    return { ...workflowNode(kind, `step-${index + 1}`, position), ...config, name };
  });
  return {
    name: AGENTS.find(({ id }) => id === agent)!.name,
    nodes,
    edges: nodes.slice(1).map((node, index) => ({ id: `edge-${index + 1}`, source: nodes[index].id, target: node.id })),
  };
}
