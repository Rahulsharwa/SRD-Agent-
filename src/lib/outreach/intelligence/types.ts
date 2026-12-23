import { z } from "zod";
import type { CampaignContext } from "../v2/context";

const guidance = z.string().trim().min(1).max(1800);
export const campaignBrief = z.strictObject({
  objective: guidance, audience: guidance, positioning: guidance, claims: guidance, instructions: z.string().trim().max(3000),
});
export const campaignStep = z.strictObject({
  objective: guidance, approach: guidance, subjectInstructions: guidance, bodyInstructions: guidance,
  cta: guidance, waitDays: z.number().int().min(0).max(60), stopConditions: guidance,
});
export const campaignSequence = z.array(campaignStep).min(1).max(8);
export const draftText = z.strictObject({
  subject: z.string().trim().min(1).max(200).regex(/^[^\r\n\0]+$/),
  body: z.string().trim().min(1).max(6000),
});
export type Brief = z.infer<typeof campaignBrief>;
export type AiStep = z.infer<typeof campaignStep>;
export type CampaignIntelligence = {
  revision: number;
  mode: "manual" | "automatic";
  brief: Brief;
  steps: AiStep[];
  approvedAt: string | null;
  approvedBy: string | null;
  history: { revision: number; brief: Brief; steps: AiStep[]; approvedAt: string | null; context?: CampaignContext }[];
  /** Present only on V2 campaigns (`architecture: "v2"`, set at creation); see outreach/v2/version.ts. */
  context?: CampaignContext;
};
export type PersonalizedDraft = z.infer<typeof draftText> & {
  id: string; cacheKey: string; step: number; generatedAt: string; evidence: string[];
  approvedAt: string | null; approvedBy: string | null;
};
/** A personalized email as stored (outreach_email_drafts), with its provenance. */
export type DraftRecord = PersonalizedDraft & {
  status: "generating" | "ready" | "approved" | "needs_review" | "failed" | "superseded" | "sent" | "preview_only";
  strategyRevision: number; agent: "outreach" | "followUp" | "v2Research" | "v2Sequence" | "v2FirstTouch" | "v2FollowUp" | null; model: string | null;
  agentPromptVersion: number | null; taskPromptVersion: number | null; profileVersion: number | null;
  executionId: string | null; editedBy: string | null;
  /** The validated V2 output (sales intelligence, technique audit); null for legacy drafts. */
  agentOutput?: Record<string, unknown> | null;
};
